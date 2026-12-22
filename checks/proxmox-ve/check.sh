#!/usr/bin/env bash
# checks/proxmox-ve/check.sh - Proxmox VE 宿主机健康巡检
#
# 用法:
#   ./checks/proxmox-ve/check.sh            巡检 hosts.conf 中的全部宿主机
#   ./checks/proxmox-ve/check.sh lab-pve    只巡检指定宿主机(可多个)
#   SSH_OPTS="-o ControlMaster=no" ./checks/proxmox-ve/check.sh   追加 ssh 参数
#
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或主机不可达
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOSTS_FILE="$SCRIPT_DIR/hosts.conf"
[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" proxmox-ve "$0" "$@"; }
. "$SCRIPT_DIR/../../lib/check-output.sh"

# ---- 阈值(可用环境变量覆盖) ----
MEM_WARN_PCT="${MEM_WARN_PCT:-10}"        # 可用内存低于该百分比告警
DISK_WARN_PCT="${DISK_WARN_PCT:-80}"
DISK_FAIL_PCT="${DISK_FAIL_PCT:-90}"
STORAGE_WARN_PCT="${STORAGE_WARN_PCT:-80}"
STORAGE_FAIL_PCT="${STORAGE_FAIL_PCT:-90}"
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

# ---- 远端采集脚本(POSIX sh) ----
read -r -d '' REMOTE_SCRIPT <<'EOS' || true
echo "PVE_VER=$(pveversion 2>/dev/null | awk -F/ '/pve-manager/{print $2; exit}')"
up=$(cut -d. -f1 /proc/uptime)
echo "UPTIME_S=$up"
echo "LOAD1=$(awk '{print $1}' /proc/loadavg)"
echo "NPROC=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo)"
echo "MEM_TOTAL_KB=$(awk '/^MemTotal/{print $2}' /proc/meminfo)"
echo "MEM_AVAIL_KB=$(awk '/^MemAvailable/{print $2}' /proc/meminfo)"
echo "ROOT_PCT=$(df / | awk 'NR==2{gsub(/%/,"",$5); print $5}')"
echo "TOP_CPU=$(ps aux --sort=-%cpu 2>/dev/null | awk 'NR==2{sub(/.*\//,"",$11); printf "%s %.0f", $11, $3}')"
# ---- VM / CT ----
if command -v qm >/dev/null 2>&1; then
  echo "VM_TOTAL=$(qm list 2>/dev/null | awk 'NR>1' | grep -c .)"
  echo "VM_RUNNING=$(qm list 2>/dev/null | awk 'NR>1 && $3=="running"' | grep -c .)"
  echo "VM_STOPPED=$(qm list 2>/dev/null | awk 'NR>1 && $3!="running"{s=s $2 " "} END{print s}')"
fi
if command -v pct >/dev/null 2>&1; then
  echo "CT_TOTAL=$(pct list 2>/dev/null | awk 'NR>1' | grep -c .)"
  echo "CT_RUNNING=$(pct list 2>/dev/null | awk 'NR>1 && $2=="running"' | grep -c .)"
  echo "CT_STOPPED=$(pct list 2>/dev/null | awk 'NR>1 && $2!="running"{s=s $NF " "} END{print s}')"
fi
# ---- 存储 ----
pvesm status 2>/dev/null | awk 'NR>1{gsub(/%/,"",$7); printf "STORAGE=%s,%s,%s,%d\n", $1, $2, $3, $7}'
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

  local pve_ver uptime_s load1 nproc mem_t mem_a root_pct top_cpu \
        vm_t vm_r vm_s ct_t ct_r ct_s
  pve_ver="$(get PVE_VER)"
  uptime_s="$(get UPTIME_S)"; load1="$(get LOAD1)"; nproc="$(get NPROC)"
  mem_t="$(get MEM_TOTAL_KB)"; mem_a="$(get MEM_AVAIL_KB)"
  root_pct="$(get ROOT_PCT)"; top_cpu="$(get TOP_CPU)"
  vm_t="$(get VM_TOTAL)"; vm_r="$(get VM_RUNNING)"; vm_s="$(get VM_STOPPED)"
  ct_t="$(get CT_TOTAL)"; ct_r="$(get CT_RUNNING)"; ct_s="$(get CT_STOPPED)"

  printf '%b\n' "  ${C_DIM}PVE ${pve_ver:-unknown} | uptime: $(( ${uptime_s:-0}/86400 )) 天 $(( ${uptime_s:-0}%86400/3600 )) 小时${C_RST}"
  [ -n "$top_cpu" ] && printf '%b\n' "  ${C_DIM}top cpu: ${top_cpu}%${C_RST}"

  # load(宿主机真实负载)
  if [ -n "$load1" ] && [ -n "$nproc" ] && [ "$nproc" -gt 0 ]; then
    awk -v l="$load1" -v n="$nproc" -v f="$LOAD_WARN_FACTOR" 'BEGIN{exit !(l > n*f)}' \
      && mark 1 "load" "$load1 (nproc=$nproc)" \
      || mark 0 "load" "$load1 (nproc=$nproc)"
  fi

  # memory
  if [ -n "$mem_t" ] && [ "$mem_t" -gt 0 ] && [ -n "$mem_a" ]; then
    local pct=$((mem_a * 100 / mem_t))
    [ "$pct" -lt "$MEM_WARN_PCT" ] \
      && mark 1 "memory" "可用 ${pct}% ($((mem_a/1024/1024))GB / $((mem_t/1024/1024))GB)" \
      || mark 0 "memory" "可用 ${pct}% ($((mem_a/1024/1024))GB / $((mem_t/1024/1024))GB)"
  fi

  # root disk
  if [ -n "$root_pct" ]; then
    if   [ "$root_pct" -ge "$DISK_FAIL_PCT" ]; then mark 2 "disk /" "${root_pct}% 已用"
    elif [ "$root_pct" -ge "$DISK_WARN_PCT" ]; then mark 1 "disk /" "${root_pct}% 已用"
    else mark 0 "disk /" "${root_pct}% 已用"; fi
  fi

  # VM / CT(停止的只作展示, 可能是故意关机)
  if [ -n "$vm_t" ]; then
    mark 0 "vm" "${vm_r:-0}/${vm_t} running"
    [ -n "$vm_s" ] && printf '%b\n' "    ${C_DIM}stopped: ${vm_s}${C_RST}"
  fi
  if [ -n "$ct_t" ] && [ "$ct_t" -gt 0 ]; then
    mark 0 "ct" "${ct_r:-0}/${ct_t} running"
    [ -n "$ct_s" ] && printf '%b\n' "    ${C_DIM}stopped: ${ct_s}${C_RST}"
  fi

  # 存储
  local stline st_name st_type st_status st_pct
  while IFS= read -r stline; do
    [ -z "$stline" ] && continue
    st_name="$(printf '%s' "$stline" | cut -d, -f1)"; st_name="${st_name#STORAGE=}"
    st_type="$(printf '%s' "$stline" | cut -d, -f2)"
    st_status="$(printf '%s' "$stline" | cut -d, -f3)"
    st_pct="$(printf '%s' "$stline" | cut -d, -f4)"
    if [ "$st_status" != "active" ]; then
      mark 2 "storage" "$st_name($st_type) 状态 $st_status" "storage.$st_name"
    elif [ "${st_pct:-0}" -ge "$STORAGE_FAIL_PCT" ]; then
      mark 2 "storage" "$st_name($st_type) ${st_pct}% 已用" "storage.$st_name"
    elif [ "${st_pct:-0}" -ge "$STORAGE_WARN_PCT" ]; then
      mark 1 "storage" "$st_name($st_type) ${st_pct}% 已用" "storage.$st_name"
    else
      mark 0 "storage" "$st_name($st_type) ${st_pct}% 已用" "storage.$st_name"
    fi
  done < <(printf '%s\n' "$out" | grep '^STORAGE=')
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

  echo "Proxmox VE 巡检 $(date '+%Y-%m-%d %H:%M:%S')"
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
