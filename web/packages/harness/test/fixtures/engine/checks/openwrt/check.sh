#!/usr/bin/env bash
# checks/openwrt/check.sh - 对拍夹具：稳定的 ok / warn 路径
#
# 用法:
#   ./checks/openwrt/check.sh                 巡检 hosts.conf 中的全部目标
#   ./checks/openwrt/check.sh parity-node-ok  只巡检指定目标
#
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = FAIL 或执行异常
#
# 输出契约与真实模块一致：--format=jsonl 时通过 ../../lib/check-jsonl.sh 适配
# marker-v2；文本模式保留同样的 mark 调用。检查项、标签、消息全部固定，
# 只有 target_start/target_end 的 observedAt 使用当前 UTC 时间。
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CONF="$SCRIPT_DIR/hosts.conf"

[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" openwrt "$0" "$@"; }
. "$SCRIPT_DIR/../../lib/check-output.sh"

if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_YEL=$'\033[33m'; C_GRN=$'\033[32m'; C_RST=$'\033[0m'
else
  C_RED=""; C_YEL=""; C_GRN=""; C_RST=""
fi

WORST=0   # 0 ok, 1 warn, 2 fail
bump() { [ "$1" -gt "$WORST" ] && WORST="$1"; return 0; }
mark() { nestwatch_mark 14 "$@"; }

targets() {
  if [ "$#" -gt 0 ]; then
    printf '%s\n' "$@"
    return 0
  fi
  [ -f "$CONF" ] || { echo "缺少 $CONF"; exit 2; }
  while IFS=$'\t' read -r target _; do
    case "$target" in ''|\#*) continue;; esac
    printf '%s\n' "$target"
  done < "$CONF"
}

check_target() {
  local target="$1"
  nestwatch_target_start "$target"
  case "$target" in
    parity-node-ok)
      mark 0 "probe" "rtt=1ms" "probe"
      mark 0 "disk" "used=20%" "disk"
      ;;
    parity-node-warn)
      mark 0 "probe" "rtt=2ms" "probe"
      mark 1 "disk" "used=85%" "disk"
      ;;
    *)
      mark 2 "probe" "target=$target" "probe"
      ;;
  esac
  nestwatch_target_end "$target"
}


# 对齐到下一个整秒再开始采集：两个模块串行执行，各自在整秒边界开始，
# 模块间 observed_at 的先后关系固定（模块 2 总比模块 1 晚一个整秒），
# history 的 observed_at DESC 排序因此不会因运行时抖动而翻转。
align_to_second_boundary() {
  local nanos wait
  nanos="$(date +%N 2>/dev/null || true)"
  case "$nanos" in
    ''|*[!0-9]*) return 0 ;;
  esac
  wait="$(awk -v n="$nanos" 'BEGIN { printf "%.3f", (1000000000 - n) / 1000000000 }')"
  sleep "$wait"
}

main() {
  align_to_second_boundary
  local target
  while IFS= read -r target; do
    [ -z "$target" ] && continue
    check_target "$target"
  done < <(targets "$@")

  case "$WORST" in
    1) printf '%b\n' "${C_YEL}结果: 存在 WARN${C_RST}" ;;
    2) printf '%b\n' "${C_RED}结果: 存在 FAIL${C_RST}" ;;
    *) printf '%b\n' "${C_GRN}结果: 全部正常${C_RST}" ;;
  esac
  return "$WORST"
}

main "$@"
