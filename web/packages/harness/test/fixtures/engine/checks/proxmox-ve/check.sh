#!/usr/bin/env bash
# checks/proxmox-ve/check.sh - 对拍夹具：fail + target.error 路径
#
# 用法:
#   ./checks/proxmox-ve/check.sh                    巡检 hosts.conf 中的全部目标
#   ./checks/proxmox-ve/check.sh parity-node-fail
#
# 退出码: 2（目标不可达 / 采集失败）
#
# 该模块固定模拟 ssh 不可达：先输出 fail 级 check 并携带 target-error
# `ssh_unreachable`，再输出 target_end；marker-v2 适配器会把 target.error
# 写进 target_results.error，模块状态 fail、退出码 2。
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CONF="$SCRIPT_DIR/hosts.conf"

[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" proxmox-ve "$0" "$@"; }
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
  mark 2 "ssh" "无法连接或采集失败" "ssh" "ssh_unreachable"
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

  printf '%b\n' "${C_RED}结果: 存在 FAIL${C_RST}"
  return "$WORST"
}

main "$@"
