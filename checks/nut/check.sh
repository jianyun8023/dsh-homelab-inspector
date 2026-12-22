#!/usr/bin/env bash
# checks/nut/check.sh - UPS 不间断电源健康巡检
#
# 用法:
#   ./checks/nut/check.sh            巡检 ups.conf 中的全部主机
#   ./checks/nut/check.sh lab-pve    只巡检指定主机(可多个)
#   SSH_OPTS="-o ControlMaster=no" ./checks/nut/check.sh   追加 ssh 参数
#
# 检查项: NUT (upsc) 可达性, UPS 状态(OL/OB/LB/RB), 电池电量,
#         剩余时间, 负载, 输入电压/温度(展示)
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或主机不可达
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOSTS_FILE="$SCRIPT_DIR/ups.conf"
[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" nut "$0" "$@"; }
. "$SCRIPT_DIR/../../lib/check-output.sh"

# ---- 阈值(可用环境变量覆盖) ----
CHARGE_WARN_PCT="${CHARGE_WARN_PCT:-30}"   # 电池电量低于该百分比告警
CHARGE_FAIL_PCT="${CHARGE_FAIL_PCT:-15}"
RUNTIME_WARN_S="${RUNTIME_WARN_S:-600}"    # 剩余时间低于该秒数告警(10 分钟)
RUNTIME_FAIL_S="${RUNTIME_FAIL_S:-300}"    # 剩余时间低于该秒数 FAIL(5 分钟)
LOAD_WARN_PCT="${LOAD_WARN_PCT:-80}"       # UPS 负载超过该百分比告警
LOAD_FAIL_PCT="${LOAD_FAIL_PCT:-95}"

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
# 兼容 Debian/PVE 与 Synology DSM(upsc 路径不同)
read -r -d '' REMOTE_SCRIPT <<'EOS' || true
# 查找 upsc 命令(Synology 在 /usr/syno/bin/upsc)
UPSC=""
command -v upsc >/dev/null 2>&1 && UPSC="upsc"
[ -z "$UPSC" ] && [ -x /usr/syno/bin/upsc ] && UPSC="/usr/syno/bin/upsc"

if [ -z "$UPSC" ]; then
  echo "UPS_FOUND=0"
else
  found=0
  # 先尝试 upsc -l 列出设备, 兜底常见名称
  for name in $("$UPSC" -l 2>/dev/null) ups auto; do
    status=$("$UPSC" "$name@localhost" ups.status 2>/dev/null)
    if [ -n "$status" ]; then
      echo "UPS_FOUND=1"
      echo "UPS_NAME=$name"
      echo "UPS_STATUS=$status"
      echo "UPS_CHARGE=$("$UPSC" "$name@localhost" battery.charge 2>/dev/null)"
      echo "UPS_RUNTIME=$("$UPSC" "$name@localhost" battery.runtime 2>/dev/null)"
      echo "UPS_LOAD=$("$UPSC" "$name@localhost" ups.load 2>/dev/null)"
      echo "UPS_MODEL=$("$UPSC" "$name@localhost" device.model 2>/dev/null)"
      echo "UPS_MFR=$("$UPSC" "$name@localhost" device.mfr 2>/dev/null)"
      echo "UPS_INPUT_V=$("$UPSC" "$name@localhost" input.voltage 2>/dev/null)"
      echo "UPS_TEMP=$("$UPSC" "$name@localhost" ups.temperature 2>/dev/null)"
      found=1
      break
    fi
  done
  [ "$found" -eq 0 ] && echo "UPS_FOUND=0"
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

  local found name status charge runtime load model mfr input_v temp
  found="$(get UPS_FOUND)"
  if [ "$found" != "1" ]; then
    mark 2 "ups" "未检测到 UPS (upsc 无响应或未安装 NUT)"
    return
  fi

  name="$(get UPS_NAME)"
  status="$(get UPS_STATUS)"
  charge="$(get UPS_CHARGE)"
  runtime="$(get UPS_RUNTIME)"
  load="$(get UPS_LOAD)"
  model="$(get UPS_MODEL)"
  mfr="$(get UPS_MFR)"
  input_v="$(get UPS_INPUT_V)"
  temp="$(get UPS_TEMP)"

  [ -n "$mfr" ] && [ -n "$model" ] && \
    printf '%b\n' "  ${C_DIM}${mfr} ${model}${C_RST}"

  # UPS 状态(OL=市电, OB=电池, LB=低电量, RB=需换电池, CHRG=充电)
  if printf '%s' "$status" | grep -q 'LB'; then
    mark 2 "ups 状态" "$status (电池电量低)"
  elif printf '%s' "$status" | grep -q 'OB'; then
    mark 1 "ups 状态" "$status (市电中断, 电池供电中)"
  elif printf '%s' "$status" | grep -q 'RB'; then
    mark 1 "ups 状态" "$status (需要更换电池)"
  elif printf '%s' "$status" | grep -q 'OL'; then
    mark 0 "ups 状态" "$status (市电正常)"
  else
    mark 1 "ups 状态" "$status"
  fi

  # 电池电量
  if [ -n "$charge" ]; then
    if   [ "$charge" -lt "$CHARGE_FAIL_PCT" ]; then mark 2 "电池电量" "${charge}%"
    elif [ "$charge" -lt "$CHARGE_WARN_PCT" ]; then mark 1 "电池电量" "${charge}%"
    else mark 0 "电池电量" "${charge}%"; fi
  fi

  # 剩余时间
  if [ -n "$runtime" ]; then
    local mins=$((runtime / 60))
    if   [ "$runtime" -lt "$RUNTIME_FAIL_S" ]; then mark 2 "剩余时间" "${mins} 分钟"
    elif [ "$runtime" -lt "$RUNTIME_WARN_S" ]; then mark 1 "剩余时间" "${mins} 分钟"
    else mark 0 "剩余时间" "${mins} 分钟"; fi
  fi

  # UPS 负载
  if [ -n "$load" ]; then
    if   [ "$load" -ge "$LOAD_FAIL_PCT" ]; then mark 2 "负载" "${load}%"
    elif [ "$load" -ge "$LOAD_WARN_PCT" ]; then mark 1 "负载" "${load}%"
    else mark 0 "负载" "${load}%"; fi
  fi

  # 输入电压 / 温度(只展示)
  [ -n "$input_v" ] && printf '%b\n' "  ${C_DIM}输入电压: ${input_v}V${C_RST}"
  [ -n "$temp" ] && printf '%b\n' "  ${C_DIM}温度: ${temp}°C${C_RST}"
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

  echo "UPS 巡检 $(date '+%Y-%m-%d %H:%M:%S')"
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
