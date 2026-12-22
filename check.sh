#!/usr/bin/env bash
# check.sh - 执行全部模块并汇总最差退出码
#
# 每个模块都会执行，不因前一个模块的 WARN/FAIL 而短路。
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或执行异常
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CHECKS_DIR="$SCRIPT_DIR/checks"

MODULES="$("$SCRIPT_DIR/lib/check-modules.sh")" || exit 2

if [ "${1:-}" = "--format=jsonl" ]; then
  shift
  json_worst=0
  for json_module in $MODULES; do
    "$CHECKS_DIR/$json_module/check.sh" --format=jsonl "$@"
    json_rc=$?
    [ "$json_rc" -gt "$json_worst" ] && json_worst="$json_rc"
  done
  exit "$json_worst"
fi

worst=0
ok_count=0
warn_count=0
fail_count=0

echo "Homelab 全量巡检 $(date '+%Y-%m-%d %H:%M:%S')"

for module in $MODULES; do
  script="$CHECKS_DIR/$module/check.sh"
  printf '\n######## %s ########\n' "$module"

  if [ ! -x "$script" ]; then
    echo "模块执行失败: 缺少可执行文件 $script"
    rc=2
  else
    "$script"
    rc=$?
    case "$rc" in
      0|1|2) ;;
      *)
        echo "模块执行失败: $module 返回未知退出码 $rc"
        rc=2
        ;;
    esac
  fi

  case "$rc" in
    0) ok_count=$((ok_count + 1)) ;;
    1) warn_count=$((warn_count + 1)) ;;
    2) fail_count=$((fail_count + 1)) ;;
  esac
  [ "$rc" -gt "$worst" ] && worst="$rc"
done

printf '\n全量汇总: %d OK, %d WARN, %d FAIL\n' "$ok_count" "$warn_count" "$fail_count"
case "$worst" in
  2) echo "结果: 存在 FAIL" ;;
  1) echo "结果: 存在 WARN" ;;
  *) echo "结果: 全部正常" ;;
esac

exit "$worst"
