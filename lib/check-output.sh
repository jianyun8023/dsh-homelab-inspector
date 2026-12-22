#!/usr/bin/env bash
# 巡检脚本的本地输出辅助。文本模式保持原布局；JSONL 适配器通过内部 marker
# 读取无歧义的 level/check key/label/target error/message。调用方需提供 bump 和颜色变量。

nestwatch_target_start() { # <target> [formatted location suffix]
  if [ "${NESTWATCH_CHECK_PROTOCOL:-}" = "marker-v2" ]; then
    printf 'NESTWATCH_TARGET_START_V2\t%s\t%s\n' "$1" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  else
    printf '\n== %s%s ==\n' "$1" "${2:-}"
  fi
}

nestwatch_target_end() { # <target>; call immediately after each target, including early returns
  if [ "${NESTWATCH_CHECK_PROTOCOL:-}" = "marker-v2" ]; then
    printf 'NESTWATCH_TARGET_END_V2\t%s\t%s\n' "$1" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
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
