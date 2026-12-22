#!/usr/bin/env bash
# checks/home-assistant/check.sh - Home Assistant OS (HAOS) 健康巡检
#
# 用法:
#   ./checks/home-assistant/check.sh             巡检 hosts.conf 中的全部 HAOS
#   ./checks/home-assistant/check.sh lab-hass    只巡检指定主机(可多个)
#   SSH_OPTS="-o ControlMaster=no" ./checks/home-assistant/check.sh   追加 ssh 参数
#
# 检查项: 系统负载/内存/数据盘, HA Core / Supervisor 状态, 插件运行状态
# 注意: HAOS 根分区是只读 squashfs(始终 100%), 磁盘水位看 /mnt/data
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或主机不可达
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOSTS_FILE="$SCRIPT_DIR/hosts.conf"
[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" home-assistant "$0" "$@"; }
. "$SCRIPT_DIR/../../lib/check-output.sh"

# ---- 阈值(可用环境变量覆盖) ----
MEM_WARN_PCT="${MEM_WARN_PCT:-10}"        # 可用内存低于该百分比告警
DISK_WARN_PCT="${DISK_WARN_PCT:-80}"      # /mnt/data 使用率
DISK_FAIL_PCT="${DISK_FAIL_PCT:-90}"
LOAD_WARN_FACTOR="${LOAD_WARN_FACTOR:-2}" # load1 > nproc * 该系数 告警

SSH_OPTS="${SSH_OPTS:--o ConnectTimeout=8 -o BatchMode=yes -o ControlPath=none}"

if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_YEL=$'\033[33m'; C_GRN=$'\033[32m'; C_DIM=$'\033[2m'; C_RST=$'\033[0m'
else
  C_RED=""; C_YEL=""; C_GRN=""; C_DIM=""; C_RST=""
fi

WORST=0   # 0 ok, 1 warn, 2 fail
bump() { [ "$1" -gt "$WORST" ] && WORST="$1"; return 0; }

mark() { nestwatch_mark 14 "$@"; }

location_of() {
  awk -F'\t' -v h="$1" '$1 == h {print $2}' "$HOSTS_FILE"
}

# ---- 远端采集脚本(POSIX sh) ----
# HAOS 上可用命令有限(busybox), ha CLI 输出为 YAML 格式 key: value
read -r -d '' REMOTE_SCRIPT <<'EOS' || true
up=$(cut -d. -f1 /proc/uptime)
echo "UPTIME_S=$up"
echo "LOAD1=$(awk '{print $1}' /proc/loadavg)"
echo "NPROC=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo)"
echo "MEM_TOTAL_KB=$(awk '/^MemTotal/{print $2}' /proc/meminfo)"
echo "MEM_AVAIL_KB=$(awk '/^MemAvailable/{print $2}' /proc/meminfo)"
echo "DATA_PCT=$(df /mnt/data 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}')"
# ---- HA Core / Supervisor ----
if command -v ha >/dev/null 2>&1; then
  core=$(ha core info 2>/dev/null)
  sup=$(ha supervisor info 2>/dev/null)
  [ -n "$core" ] && echo "CORE_VER=$(printf '%s\n' "$core" | awk -F': ' '/^version:/{print $2}')"
  [ -n "$core" ] && echo "CORE_UPDATE=$(printf '%s\n' "$core" | awk -F': ' '/^update_available:/{print $2}')"
  [ -n "$core" ] && echo "CORE_BOOT=$(printf '%s\n' "$core" | awk -F': ' '/^boot:/{print $2}')"
  [ -n "$sup" ] && echo "SUP_VER=$(printf '%s\n' "$sup" | awk -F': ' '/^version:/{print $2}')"
  [ -n "$sup" ] && echo "SUP_HEALTHY=$(printf '%s\n' "$sup" | awk -F': ' '/^healthy:/{print $2}')"
  [ -n "$sup" ] && echo "SUP_UPDATE=$(printf '%s\n' "$sup" | awk -F': ' '/^update_available:/{print $2}')"
  # 插件状态: 列出未运行(非 started)的插件
  ha addons 2>/dev/null | awk '
    /^[[:space:]]*name:/{n=$2}
    /^[[:space:]]*state:/{s=$2; if (n!="" && s!="started") printf "BAD_ADDON=%s,%s\n", n, s}
    /^[[:space:]]*slug:/{n=""}
  '
  # 插件总数
  echo "ADDON_TOTAL=$(ha addons 2>/dev/null | grep -cE '^[[:space:]]*slug:')"
fi
echo "COLLECT_DONE=1"
EOS

check_host() {
  local host="$1" loc
  loc="$(location_of "$host")"
  [ -n "$loc" ] && loc=" ($loc)"
  nestwatch_target_start "$host" "$loc"

  local out
  if ! out="$(printf '%s\n' "$REMOTE_SCRIPT" | ssh -o BatchMode=yes -o StrictHostKeyChecking=yes $SSH_OPTS "$host" 'sh -s' 2>/dev/null)"; then
    mark 2 "ssh" "无法连接或采集失败" "ssh" "ssh_unreachable"
    return
  fi
  if ! printf '%s\n' "$out" | grep -q '^COLLECT_DONE=1$'; then
    mark 2 "ssh" "无法连接或采集失败" "ssh" "collector_error"
    return
  fi
  mark 0 "ssh" "连接正常"

  get() { printf '%s\n' "$out" | awk -F= -v k="$1" '$1==k{sub("^"k"=","",$0); print; exit}'; }

  local uptime_s load1 nproc mem_t mem_a data_pct \
        core_ver core_update core_boot sup_ver sup_healthy sup_update addon_total
  uptime_s="$(get UPTIME_S)"; load1="$(get LOAD1)"; nproc="$(get NPROC)"
  mem_t="$(get MEM_TOTAL_KB)"; mem_a="$(get MEM_AVAIL_KB)"; data_pct="$(get DATA_PCT)"
  core_ver="$(get CORE_VER)"; core_update="$(get CORE_UPDATE)"; core_boot="$(get CORE_BOOT)"
  sup_ver="$(get SUP_VER)"; sup_healthy="$(get SUP_HEALTHY)"; sup_update="$(get SUP_UPDATE)"
  addon_total="$(get ADDON_TOTAL)"

  [ -n "$uptime_s" ] && \
    printf '%b\n' "  ${C_DIM}uptime: $((uptime_s/86400)) 天 $((uptime_s%86400/3600)) 小时${C_RST}"

  # load
  if [ -n "$load1" ] && [ -n "$nproc" ] && [ "$nproc" -gt 0 ]; then
    awk -v l="$load1" -v n="$nproc" -v f="$LOAD_WARN_FACTOR" 'BEGIN{exit !(l > n*f)}' \
      && mark 1 "load" "$load1 (nproc=$nproc)" \
      || mark 0 "load" "$load1 (nproc=$nproc)"
  fi

  # memory
  if [ -n "$mem_t" ] && [ "$mem_t" -gt 0 ] && [ -n "$mem_a" ]; then
    local pct=$((mem_a * 100 / mem_t))
    [ "$pct" -lt "$MEM_WARN_PCT" ] \
      && mark 1 "memory" "可用 ${pct}% ($((mem_a/1024))MB / $((mem_t/1024))MB)" \
      || mark 0 "memory" "可用 ${pct}% ($((mem_a/1024))MB / $((mem_t/1024))MB)"
  fi

  # 数据盘(HAOS 根分区只读, 看 /mnt/data)
  if [ -n "$data_pct" ]; then
    if   [ "$data_pct" -ge "$DISK_FAIL_PCT" ]; then mark 2 "disk /mnt/data" "${data_pct}% 已用"
    elif [ "$data_pct" -ge "$DISK_WARN_PCT" ]; then mark 1 "disk /mnt/data" "${data_pct}% 已用"
    else mark 0 "disk /mnt/data" "${data_pct}% 已用"; fi
  fi

  # HA Core
  if [ -n "$core_ver" ]; then
    if [ "$core_boot" = "true" ]; then
      mark 0 "ha core" "$core_ver (boot 开启)" "ha core"
    else
      mark 1 "ha core" "$core_ver (boot 关闭)" "ha core"
    fi
    [ "$core_update" = "true" ] && mark 1 "ha core" "有可用更新" "ha core update"
  fi

  # Supervisor
  if [ -n "$sup_ver" ]; then
    if [ "$sup_healthy" = "true" ]; then
      mark 0 "supervisor" "$sup_ver healthy" "supervisor"
    else
      mark 2 "supervisor" "$sup_ver 状态 $sup_healthy" "supervisor"
    fi
    [ "$sup_update" = "true" ] && mark 1 "supervisor" "有可用更新" "supervisor update"
  fi

  # 插件
  local aline aname astate bad
  bad=0
  while IFS= read -r aline; do
    [ -z "$aline" ] && continue
    aline="${aline#BAD_ADDON=}"
    aname="${aline%%,*}"; astate="${aline#*,}"
    [ "$bad" -eq 0 ] && bad=1
    mark 1 "addon $aname" "状态 $astate"
  done < <(printf '%s\n' "$out" | grep '^BAD_ADDON=')
  if [ -n "$addon_total" ]; then
    if [ "$bad" -eq 0 ]; then
      mark 0 "addons" "${addon_total} 个全部运行中"
    else
      mark 1 "addons" "${addon_total} 个, 存在未运行"
    fi
  fi
}

main() {
  local hosts=()
  if [ "$#" -gt 0 ]; then
    hosts=("$@")
  else
    [ -f "$HOSTS_FILE" ] || { echo "缺少 $HOSTS_FILE"; exit 2; }
    while IFS=$'\t' read -r h _; do
      case "$h" in ''|\#*) continue;; esac
      hosts+=("$h")
    done < "$HOSTS_FILE"
  fi

  echo "Home Assistant OS 巡检 $(date '+%Y-%m-%d %H:%M:%S')"
  local h
  for h in "${hosts[@]}"; do check_host "$h"; nestwatch_target_end "$h"; done

  echo
  case "$WORST" in
    2) printf '%b\n' "${C_RED}结果: 存在 FAIL${C_RST}" ;;
    1) printf '%b\n' "${C_YEL}结果: 存在 WARN${C_RST}" ;;
    *) printf '%b\n' "${C_GRN}结果: 全部正常${C_RST}" ;;
  esac
  return "$WORST"
}

main "$@"
