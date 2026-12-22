#!/usr/bin/env bash
# checks/dsm/check.sh - 群晖 DSM 健康巡检
#
# 用法:
#   ./checks/dsm/check.sh              巡检 hosts.conf 中的全部主机
#   ./checks/dsm/check.sh lab-dsm      只巡检指定主机(可多个)
#   SSH_OPTS="-o ControlMaster=no" ./checks/dsm/check.sh   追加 ssh 参数
#
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或主机不可达
# 注: 硬盘 SMART 由 scrutiny 模块覆盖, 本模块不重复检查
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOSTS_FILE="$SCRIPT_DIR/hosts.conf"
[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" dsm "$0" "$@"; }
. "$SCRIPT_DIR/../../lib/check-output.sh"

# ---- 阈值(可用环境变量覆盖) ----
MEM_WARN_PCT="${MEM_WARN_PCT:-10}"        # 可用内存低于该百分比告警
DISK_WARN_PCT="${DISK_WARN_PCT:-80}"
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

mark() { nestwatch_mark 12 "$@"; }

location_of() {
  awk -F'\t' -v h="$1" '$1 == h {print $2}' "$HOSTS_FILE"
}

# ---- 远端采集脚本(Synology ash) ----
read -r -d '' REMOTE_SCRIPT <<'EOS' || true
echo "DSM_VER=$(awk -F'"' '/productversion/{v=$2} /buildnumber/{b=$2} END{print v" ("b")"}' /etc/VERSION 2>/dev/null)"
up=$(cut -d. -f1 /proc/uptime)
echo "UPTIME_S=$up"
echo "LOAD1=$(awk '{print $1}' /proc/loadavg)"
echo "NPROC=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo)"
echo "MEM_TOTAL_KB=$(awk '/^MemTotal/{print $2}' /proc/meminfo)"
echo "MEM_AVAIL_KB=$(awk '/^MemAvailable/{print $2}' /proc/meminfo)"
echo "ROOT_PCT=$(df / | awk 'NR==2{gsub(/%/,"",$5); print $5}')"
# ---- 存储卷 ----
df -P 2>/dev/null | awk '$6 ~ /^\/volume[0-9]+$/ {gsub(/%/,"",$5); printf "VOL=%s,%s\n", $6, $5}'
# ---- md 阵列状态([UU] 正常, 含 _ 为降级) ----
awk '/^md[0-9]/{dev=$1; type=$4; next} dev && /\[[U_]+\]/{s=$0; sub(/.*\[/,"",s); sub(/\].*/,"",s); printf "MD=%s,%s,%s\n", dev, type, s; dev=""}' /proc/mdstat 2>/dev/null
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

  local ver uptime_s load1 nproc mem_t mem_a root_pct
  ver="$(get DSM_VER)"
  uptime_s="$(get UPTIME_S)"; load1="$(get LOAD1)"; nproc="$(get NPROC)"
  mem_t="$(get MEM_TOTAL_KB)"; mem_a="$(get MEM_AVAIL_KB)"; root_pct="$(get ROOT_PCT)"

  printf '%b\n' "  ${C_DIM}DSM ${ver:-unknown} | uptime: $(( ${uptime_s:-0}/86400 )) 天 $(( ${uptime_s:-0}%86400/3600 )) 小时${C_RST}"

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

  # root disk
  if [ -n "$root_pct" ]; then
    if   [ "$root_pct" -ge "$DISK_FAIL_PCT" ]; then mark 2 "disk /" "${root_pct}% 已用"
    elif [ "$root_pct" -ge "$DISK_WARN_PCT" ]; then mark 1 "disk /" "${root_pct}% 已用"
    else mark 0 "disk /" "${root_pct}% 已用"; fi
  fi

  # 存储卷
  local vline vmnt vpct
  while IFS= read -r vline; do
    [ -z "$vline" ] && continue
    vmnt="$(printf '%s' "$vline" | cut -d, -f1)"; vmnt="${vmnt#VOL=}"
    vpct="$(printf '%s' "$vline" | cut -d, -f2)"
    if   [ "${vpct:-0}" -ge "$DISK_FAIL_PCT" ]; then mark 2 "vol $vmnt" "${vpct}% 已用"
    elif [ "${vpct:-0}" -ge "$DISK_WARN_PCT" ]; then mark 1 "vol $vmnt" "${vpct}% 已用"
    else mark 0 "vol $vmnt" "${vpct}% 已用"; fi
  done < <(printf '%s\n' "$out" | grep '^VOL=')

  # md 阵列
  # md0(系统)/md1(交换) raid1 跨全部机箱槽位, 空盘位显示为 "_" 属群晖常态, 只展示;
  # 数据阵列(md2+)出现降级才 FAIL
  local mline mdev mtype mstat degraded="" sysgap="" total=0
  while IFS= read -r mline; do
    [ -z "$mline" ] && continue
    mdev="$(printf '%s' "$mline" | cut -d, -f1)"; mdev="${mdev#MD=}"
    mtype="$(printf '%s' "$mline" | cut -d, -f2)"
    mstat="$(printf '%s' "$mline" | cut -d, -f3)"
    total=$((total+1))
    case "$mstat" in
      *_*)
        case "$mdev" in
          md0|md1) sysgap="$sysgap $mdev($mstat)" ;;
          *) degraded="$degraded $mdev($mtype:$mstat)" ;;
        esac ;;
    esac
  done < <(printf '%s\n' "$out" | grep '^MD=')
  [ -n "$sysgap" ] && printf '%b\n' "    ${C_DIM}md0/md1 空槽位:${sysgap} (空盘位, 群晖常态)${C_RST}"
  if [ -n "$degraded" ]; then
    mark 2 "raid" "数据阵列降级:$degraded"
  elif [ "$total" -gt 0 ]; then
    mark 0 "raid" "$total 组 md 阵列数据面完整"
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

  echo "群晖 DSM 巡检 $(date '+%Y-%m-%d %H:%M:%S')"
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
