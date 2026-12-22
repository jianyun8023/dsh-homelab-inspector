#!/usr/bin/env bash
# checks/fnos/check.sh - fnOS NAS 健康巡检
#
# 用法:
#   ./checks/fnos/check.sh            巡检 hosts.conf 中的全部主机
#   ./checks/fnos/check.sh lab-nas    只巡检指定主机(可多个)
#   SSH_OPTS="-o ControlMaster=no" ./checks/fnos/check.sh   追加 ssh 参数
#
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或主机不可达
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOSTS_FILE="$SCRIPT_DIR/hosts.conf"
[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" fnos "$0" "$@"; }
. "$SCRIPT_DIR/../../lib/check-output.sh"
SYSTEMD_IGNORE_FILE="$SCRIPT_DIR/systemd-ignore.conf"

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

ignored_units_of() {
  [ -f "$SYSTEMD_IGNORE_FILE" ] || return 0
  awk -F'\t' -v h="$1" '$1 == h {print $2}' "$SYSTEMD_IGNORE_FILE"
}

# ---- 远端采集脚本(POSIX sh) ----
read -r -d '' REMOTE_SCRIPT <<'EOS' || true
up=$(cut -d. -f1 /proc/uptime)
echo "UPTIME_S=$up"
echo "LOAD1=$(awk '{print $1}' /proc/loadavg)"
echo "NPROC=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo)"
echo "MEM_TOTAL_KB=$(awk '/^MemTotal/{print $2}' /proc/meminfo)"
echo "MEM_AVAIL_KB=$(awk '/^MemAvailable/{print $2}' /proc/meminfo)"
echo "ROOT_PCT=$(df / | awk 'NR==2{gsub(/%/,"",$5); print $5}')"
# ---- 存储卷(fnOS trim 卷: /vol<N> 与 /fs, 不含网络子挂载) ----
df -P 2>/dev/null | awk '$6 ~ /^\/vol[0-9]+$/ || $6 == "/fs" {gsub(/%/,"",$5); printf "VOL=%s,%s\n", $6, $5}'
# ---- 磁盘 SMART ----
for d in $(lsblk -d -n -o NAME,TYPE 2>/dev/null | awk '$2=="disk"{print $1}'); do
  r=$(smartctl -H /dev/$d 2>/dev/null | awk '/overall-health|Health Status/{print $NF; exit}')
  echo "DISK=$d,${r:-UNKNOWN}"
done
# ---- systemd 失败单元 ----
echo "FAILED_UNITS=$(systemctl --failed --no-legend 2>/dev/null | awk '$1=="●"{printf "%s ", $2} $1!="●"{printf "%s ", $1}' | tr -s ' ')"
# ---- docker ----
if command -v docker >/dev/null 2>&1; then
  echo "DOCKER_RUNNING=$(docker ps -q 2>/dev/null | grep -c .)"
  echo "DOCKER_TOTAL=$(docker ps -a -q 2>/dev/null | grep -c .)"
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

  local uptime_s load1 nproc mem_t mem_a root_pct failed drun dtot
  uptime_s="$(get UPTIME_S)"; load1="$(get LOAD1)"; nproc="$(get NPROC)"
  mem_t="$(get MEM_TOTAL_KB)"; mem_a="$(get MEM_AVAIL_KB)"
  root_pct="$(get ROOT_PCT)"; failed="$(get FAILED_UNITS)"
  drun="$(get DOCKER_RUNNING)"; dtot="$(get DOCKER_TOTAL)"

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

  # 磁盘 SMART
  local dline dname dres
  while IFS= read -r dline; do
    [ -z "$dline" ] && continue
    dname="$(printf '%s' "$dline" | cut -d, -f1)"; dname="${dname#DISK=}"
    dres="$(printf '%s' "$dline" | cut -d, -f2)"
    case "$dres" in PASSED|OK) mark 0 "smart $dname" "$dres" ;; *) mark 2 "smart $dname" "$dres" ;; esac
  done < <(printf '%s\n' "$out" | grep '^DISK=')

  # systemd 失败单元（按主机过滤已确认可忽略项）
  local ignored actionable suppressed unit
  ignored="$(ignored_units_of "$host")"
  actionable=""
  suppressed=""
  for unit in $failed; do
    case " $ignored " in
      *" $unit "*) suppressed="${suppressed}${suppressed:+ }$unit" ;;
      *) actionable="${actionable}${actionable:+ }$unit" ;;
    esac
  done
  if [ -n "$actionable" ]; then
    mark 1 "systemd" "失败单元: $actionable"
  else
    mark 0 "systemd" "无未忽略的失败单元"
  fi
  [ -n "$suppressed" ] && printf '%b\n' "    ${C_DIM}已忽略: ${suppressed}${C_RST}"

  # docker
  [ -n "$drun" ] && mark 0 "docker" "${drun}/${dtot:-0} 容器运行中"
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

  echo "fnOS NAS 巡检 $(date '+%Y-%m-%d %H:%M:%S')"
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
