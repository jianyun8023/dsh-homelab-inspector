#!/usr/bin/env bash
# checks/tplink/check.sh - TP-LINK XDR/7DR AP 只读巡检（本地 Web API）
#
# 用法:
#   ./checks/tplink/check.sh                  巡检 hosts.conf 中的全部 AP
#   ./checks/tplink/check.sh lab-ap           只巡检指定 AP（可多个）
#   ./checks/tplink/check.sh --format=jsonl   输出版本化 JSONL
#
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或设备不可达
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOSTS_FILE="$SCRIPT_DIR/hosts.conf"
[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" tplink "$0" "$@"; }
. "$SCRIPT_DIR/../../lib/check-output.sh"

if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_YEL=$'\033[33m'; C_GRN=$'\033[32m'; C_DIM=$'\033[2m'; C_RST=$'\033[0m'
else
  C_RED=""; C_YEL=""; C_GRN=""; C_DIM=""; C_RST=""
fi

WORST=0
bump() { [ "$1" -gt "$WORST" ] && WORST="$1"; return 0; }
mark() { nestwatch_mark 14 "$@"; }

location_of() {
  awk -F'\t' -v h="$1" '$1 == h {print $2; exit}' "$HOSTS_FILE"
}

address_of() {
  awk -F'\t' -v h="$1" '$1 == h {print $3; exit}' "$HOSTS_FILE"
}

get_value() {
  printf '%s\n' "$1" | awk -F= -v k="$2" '$1 == k {sub("^" k "=", "", $0); print; exit}'
}

run_collector() {
  local collector="${NESTWATCH_TPLINK_COLLECTOR:-}"
  if [ -n "$collector" ]; then
    "$collector" "$1"
    return $?
  fi
  # 采集器是插件内 TS 实现（lib/collector 由 mise run build 生成）。
  local node_collector="$SCRIPT_DIR/../../web/packages/harness/scripts/tplink-collector.js"
  if command -v node >/dev/null 2>&1 && [ -f "$node_collector" ]; then
    node "$node_collector" "$1"
    return $?
  fi
  echo "采集失败: 缺少 tplink-collector.js（先运行 mise run build）" >&2
  return 2
}

check_ap() {
  local target="$1" loc address
  loc="$(location_of "$target")"
  address="$(address_of "$target")"
  [ -n "$loc" ] && loc=" ($loc)"
  nestwatch_target_start "$target" "$loc"

  if [ -z "$address" ]; then
    mark 2 "api" "采集失败: hosts.conf 中缺少管理地址" "api" "collector_error"
    return
  fi
  if [ -z "${NESTWATCH_TPLINK_PASSWORD:-}" ]; then
    mark 2 "api" "缺少凭据配置" "api" "collector_error"
    return
  fi

  local out err_file collector_rc error_line
  err_file="$(mktemp "${TMPDIR:-/tmp}/nestwatch-tplink.XXXXXX")" || {
    mark 2 "api" "采集失败: 无法创建临时文件" "api" "collector_error"
    return
  }
  out="$(run_collector "$address" 2>"$err_file")"
  collector_rc=$?
  error_line="$(grep -v '^exit status [0-9]' "$err_file" 2>/dev/null | tail -n 1)"
  if [ "$collector_rc" -ne 0 ] || ! printf '%s\n' "$out" | grep -q '^COLLECT_DONE=1$'; then
    rm -f "$err_file"
    mark 2 "api" "采集失败或不可达${error_line:+: $error_line}" "api" "collector_error"
    return
  fi

  if [ -s "$err_file" ]; then
    while IFS= read -r error_line; do
      [ -n "$error_line" ] && printf '%b\n' "  ${C_DIM}$error_line${C_RST}"
    done < "$err_file"
  fi
  rm -f "$err_file"

  local total wired wifi_2g wifi_5g guest unknown model hardware firmware client_count
  total="$(get_value "$out" CLIENTS_TOTAL)"
  wired="$(get_value "$out" WIRED)"
  wifi_2g="$(get_value "$out" WIFI_2G)"
  wifi_5g="$(get_value "$out" WIFI_5G)"
  guest="$(get_value "$out" GUEST)"
  unknown="$(get_value "$out" UNKNOWN)"
  model="$(get_value "$out" MODEL)"
  hardware="$(get_value "$out" HW)"
  firmware="$(get_value "$out" FW)"
  if [ -z "$total" ] || [ -z "$wired" ] || [ -z "$wifi_2g" ] || [ -z "$wifi_5g" ] || [ -z "$guest" ] || [ -z "$unknown" ]; then
    mark 2 "api" "采集响应异常: 客户端统计缺失" "api" "collector_error"
    return
  fi
  case "$total:$wired:$wifi_2g:$wifi_5g:$guest:$unknown" in
    *[!0-9:]*) mark 2 "api" "采集响应异常: 客户端统计无效" "api" "collector_error"; return ;;
  esac
  client_count="$(printf '%s\n' "$out" | grep -c '^CLIENT=')"
  if [ "$client_count" -ne "$total" ] || [ $((wired + wifi_2g + wifi_5g + guest + unknown)) -ne "$total" ]; then
    mark 2 "api" "采集响应异常: 客户端明细与统计不一致" "api" "collector_error"
    return
  fi
  if [ -z "$model" ] || [ -z "$hardware" ] || [ -z "$firmware" ]; then
    mark 2 "api" "采集响应异常: 固件信息缺失" "api" "collector_error"
    return
  fi

  mark 0 "api" "管理面可达，认证成功"
  local summary="$total 台 (有线 $wired / 2.4G $wifi_2g / 5G $wifi_5g)"
  [ "$guest" -gt 0 ] && summary="$summary / 访客 $guest"
  [ "$unknown" -gt 0 ] && summary="$summary / 未知 $unknown"
  mark 0 "clients" "$summary"
  printf '%b\n' "  ${C_DIM}firmware: $model | HW $hardware | FW $firmware${C_RST}"

  local info_key info_value
  while IFS=$'\t' read -r _ info_key info_value; do
    [ -z "$info_key" ] && continue
    printf '%b\n' "  ${C_DIM}$info_key: $info_value${C_RST}"
  done < <(printf '%s\n' "$out" | grep '^INFO_V1')

  local line mac ip hostname connection connect_time fingerprint
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    line="${line#CLIENT=}"
    IFS=$'\t' read -r mac ip hostname connection connect_time fingerprint <<< "$line"
    printf '%b\n' "  ${C_DIM}client: $mac | $ip | $hostname | $connection | online $connect_time | $fingerprint${C_RST}"
  done < <(printf '%s\n' "$out" | grep '^CLIENT=')

  local detail_mac detail_fields
  while IFS=$'\t' read -r _ detail_mac detail_fields; do
    if [ -z "$detail_mac" ] || [ -z "$detail_fields" ]; then
      continue
    fi
    printf '%b\n' "  ${C_DIM}client-detail: $detail_mac | $detail_fields${C_RST}"
  done < <(printf '%s\n' "$out" | grep '^CLIENT_DETAIL_V1')
}

main() {
  local targets=()
  if [ "$#" -gt 0 ]; then
    targets=("$@")
  else
    [ -f "$HOSTS_FILE" ] || { echo "缺少 $HOSTS_FILE"; exit 2; }
    while IFS=$'\t' read -r target _; do
      case "$target" in ''|\#*) continue;; esac
      targets+=("$target")
    done < "$HOSTS_FILE"
  fi

  echo "TP-LINK AP 巡检 $(date '+%Y-%m-%d %H:%M:%S')"
  local target
  for target in "${targets[@]}"; do check_ap "$target"; nestwatch_target_end "$target"; done

  echo
  case "$WORST" in
    2) printf '%b\n' "${C_RED}结果: 存在 FAIL${C_RST}" ;;
    1) printf '%b\n' "${C_YEL}结果: 存在 WARN${C_RST}" ;;
    *) printf '%b\n' "${C_GRN}结果: 全部正常${C_RST}" ;;
  esac
  return "$WORST"
}

main "$@"
