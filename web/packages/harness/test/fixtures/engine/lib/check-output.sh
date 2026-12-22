#!/usr/bin/env bash
# 巡检脚本的本地输出辅助（对拍夹具副本，协议与仓库根 lib/check-output.sh 一致）。
# 文本模式保持原布局；JSONL 适配器通过内部 marker 读取无歧义的
# level/check key/label/target error/message。调用方需提供 bump 和颜色变量。
#
# 唯一差异：marker 时间固定输出 9 位小数（.000000001Z）。Go Collector 的
# target_results.observed_at 是 RFC3339Nano 字符串，而 formatTime(now) 会裁掉
# 尾随 0；若 marker 只到秒，同一秒内 "…43Z" 会按字符串比较大于 "…43.123Z"，
# 导致 LatestTargetAt(now) 查不到刚写入的结果。夹具用固定小数位避免这个
# 字符串比较边界，同时仍是合法的 RFC3339Nano 时间。
NESTWATCH_NOW_CACHE=""
nestwatch_now() {
  # 同一个模块进程内所有 target 共用同一个 observedAt，避免模块内目标跨秒导致
  # target_results.observed_at 排序不稳定（history 按 observed_at DESC 排序）。
  if [ -z "$NESTWATCH_NOW_CACHE" ]; then
    NESTWATCH_NOW_CACHE="$(date -u '+%Y-%m-%dT%H:%M:%S.000000001Z')"
  fi
  printf '%s\n' "$NESTWATCH_NOW_CACHE"
}

nestwatch_target_start() { # <target> [formatted location suffix]
  if [ "${NESTWATCH_CHECK_PROTOCOL:-}" = "marker-v2" ]; then
    printf 'NESTWATCH_TARGET_START_V2\t%s\t%s\n' "$1" "$(nestwatch_now)"
  else
    printf '\n== %s%s ==\n' "$1" "${2:-}"
  fi
}

nestwatch_target_end() { # <target>; call immediately after each target, including early returns
  if [ "${NESTWATCH_CHECK_PROTOCOL:-}" = "marker-v2" ]; then
    printf 'NESTWATCH_TARGET_END_V2\t%s\t%s\n' "$1" "$(nestwatch_now)"
  fi
}

nestwatch_mark() { # <width> <level> <label> <value> [stable-check-key] [target-error]
  local width="$1" lv="$2" label="$3" val="$4" check_key="${5:-$3}" target_error="${6:-}" tag
  bump "$lv"

  if [ "${NESTWATCH_CHECK_PROTOCOL:-}" = "marker-v2" ]; then
    printf 'NESTWATCH_CHECK_V2\t%s\t%s\t%s\t%s\t%s\n' "$lv" "$check_key" "$label" "$target_error" "$val"
    return
  fi

  case "$lv" in
    2) tag="${C_RED}FAIL${C_RST}" ;;
    1) tag="${C_YEL}WARN${C_RST}" ;;
    *) tag="${C_GRN}OK  ${C_RST}" ;;
  esac
  printf '  [%b] %-*s %s\n' "$tag" "$width" "$label" "$val"
}
