#!/usr/bin/env bash
# checks/scrutiny/check.sh - Scrutiny 硬盘健康监控巡检(通过 HTTP API)
#
# 用法:
#   ./checks/scrutiny/check.sh              巡检 instances.conf 中的全部实例
#   ./checks/scrutiny/check.sh smart        只巡检指定实例(可多个)
#   SCRUTINY_URL=https://x ./checks/scrutiny/check.sh -   巡检临时地址
#
# 依赖: curl, jq
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或实例不可达
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTANCES_FILE="$SCRIPT_DIR/instances.conf"
IGNORED_DEVICES_FILE="$SCRIPT_DIR/ignored-devices.conf"
FORMAT="text"
[ "${1:-}" = "--format=jsonl" ] && { FORMAT="jsonl"; shift; }

# ---- 阈值(可用环境变量覆盖) ----
TEMP_WARN_C="${TEMP_WARN_C:-60}"    # 盘温超过告警
TEMP_FAIL_C="${TEMP_FAIL_C:-75}"
STALE_WARN_DAYS="${STALE_WARN_DAYS:-1}"   # 采集数据超过该天数未更新告警
CURL_TIMEOUT="${CURL_TIMEOUT:-10}"

if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_YEL=$'\033[33m'; C_GRN=$'\033[32m'; C_DIM=$'\033[2m'; C_RST=$'\033[0m'
else
  C_RED=""; C_YEL=""; C_GRN=""; C_DIM=""; C_RST=""
fi

WORST=0   # 0 ok, 1 warn, 2 fail
TARGET_WORST=0
TARGET_ERROR=""
CURRENT_TARGET=""
bump() { [ "$1" -gt "$WORST" ] && WORST="$1"; return 0; }

emit_service_status() {
  [ "$FORMAT" = "jsonl" ] || return 0
  local level="$1" evidence_json="$2" status
  status="$(status_of "$level")"
  emit_event "$(jq -cn --arg target "$CURRENT_TARGET" --arg resource "$CURRENT_TARGET" --arg status "$status" --argjson evidence "$evidence_json" '{schemaVersion:2,type:"service_status",module:"scrutiny",collectorTarget:$target,resourceId:$resource,status:$status,evidence:$evidence}')"
}

status_of() {
  case "$1" in
    2) printf 'fail' ;;
    1) printf 'warn' ;;
    *) printf 'ok' ;;
  esac
}

emit_event() {
  printf '%s\n' "$1"
}

begin_target() {
  CURRENT_TARGET="$1"
  TARGET_WORST=0
  TARGET_ERROR=""
  if [ "$FORMAT" = "jsonl" ]; then
    emit_event "$(jq -cn --arg observed_at "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" --arg target "$CURRENT_TARGET" '{schemaVersion:2,observedAt:$observed_at,type:"target_start",module:"scrutiny",collectorTarget:$target}')"
  elif [ -n "$2" ]; then
    printf '\n== %s (%s) ==\n' "$CURRENT_TARGET" "$2"
  else
    printf '\n== %s ==\n' "$CURRENT_TARGET"
  fi
}

end_target() {
  if [ "$FORMAT" = "jsonl" ]; then
    local status error_json
    status="$(status_of "$TARGET_WORST")"
    error_json="null"
    [ -n "$TARGET_ERROR" ] && error_json="$(jq -cn --arg error "$TARGET_ERROR" '$error')"
    emit_event "$(jq -cn --arg observed_at "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" --arg target "$CURRENT_TARGET" --arg status "$status" --argjson error "$error_json" '{schemaVersion:2,observedAt:$observed_at,type:"target_end",module:"scrutiny",collectorTarget:$target,status:$status,error:$error}')"
  fi
  CURRENT_TARGET=""
}

mark() { # mark <level:0|1|2> <label> <value> [stable-check-suffix]
  local lv="$1" label="$2" val="$3" check_suffix="${4:-$2}" tag status check_id
  case "$lv" in
    2) tag="${C_RED}FAIL${C_RST}" ;;
    1) tag="${C_YEL}WARN${C_RST}" ;;
    *) tag="${C_GRN}OK  ${C_RST}" ;;
  esac
  bump "$lv"
  [ "$lv" -gt "$TARGET_WORST" ] && TARGET_WORST="$lv"
  if [ "$FORMAT" = "jsonl" ]; then
    status="$(status_of "$lv")"
    check_id="scrutiny.$CURRENT_TARGET.$check_suffix"
    emit_event "$(jq -cn --arg target "$CURRENT_TARGET" --arg check_id "$check_id" --arg status "$status" --arg check_label "$label" --arg message "$val" '{schemaVersion:2,type:"check",module:"scrutiny",collectorTarget:$target,checkId:$check_id,status:$status,"label":$check_label,message:$message}')"
  else
    printf '  [%b] %-12s %s\n' "$tag" "$label" "$val"
  fi
}

note() {
  if [ "$FORMAT" = "jsonl" ]; then
    emit_event "$(jq -cn --arg target "$CURRENT_TARGET" --arg message "$1" '{schemaVersion:2,type:"note",module:"scrutiny",collectorTarget:$target,message:$message}')"
  else
    printf '%b\n' "    ${C_DIM}$1${C_RST}"
  fi
}

command -v jq >/dev/null 2>&1 || { echo "缺少依赖: jq"; exit 2; }

url_of() {
  awk -F'\t' -v n="$1" '$1 == n {print $2}' "$INSTANCES_FILE"
}

ignore_reason() {
  [ -f "$IGNORED_DEVICES_FILE" ] || return 0
  awk -F'\t' -v h="$1" -v d="$2" '$1 == h && $2 == d {print $3; exit}' "$IGNORED_DEVICES_FILE"
}

check_instance() {
  local name="$1" url="$2"
  begin_target "$name" "$url"

  local json curl_rc=0
  json="$(curl -s ${SCRUTINY_CA_CERT:+--cacert "$SCRUTINY_CA_CERT"} -m "$CURL_TIMEOUT" "$url/api/summary" 2>/dev/null)" || curl_rc=$?
  if [ "$curl_rc" -ne 0 ]; then
    mark 2 "api" "无法访问或返回异常" "api"
    emit_service_status 2 "$(jq -cn --arg url "$url" --arg reason "unreachable" --argjson curl_exit "$curl_rc" '{url:$url,reason:$reason,curlExitCode:$curl_exit}')"
    TARGET_ERROR="collector_error"
    end_target
    return
  fi

  if ! printf '%s' "$json" | jq -e '.data.summary | type == "object"' >/dev/null 2>&1; then
    mark 2 "api" "无法访问或返回异常" "api"
    emit_service_status 2 "$(jq -cn --arg url "$url" --arg reason "invalid_summary" '{url:$url,reason:$reason}')"
    TARGET_ERROR="collector_error"
    end_target
    return
  fi

  local total active
  total="$(printf '%s' "$json" | jq '.data.summary | length')"
  active="$(printf '%s' "$json" | jq '[.data.summary[] | select(.device.archived == false and .device.muted == false)] | length')"
  mark 0 "api" "在线, ${active} 块盘监控中 (共 $total, 归档/静默 $((total - active)))" "api"

  local devices
  if ! devices="$(printf '%s' "$json" | jq -r '
    .data.summary | to_entries[]
    | .key as $entry_id
    | .value
    | select(.device.archived == false and .device.muted == false)
    | (.smart.collector_date // "") as $collected
    | [ $entry_id,
        (.device.host_id // "unknown"),
        .device.device_name,
        .device.model_name,
        .device.device_status,
        (.smart.temp // ""),
        $collected,
        (if $collected == "" then "" else (((now - ($collected | fromdateiso8601)) / 86400) | floor) end) ]
    | @tsv')"; then
    mark 2 "api" "设备数据解析失败" "payload"
    emit_service_status 2 "$(jq -cn --arg url "$url" --arg reason "device_data_parse" '{url:$url,reason:$reason}')"
    TARGET_ERROR="collector_error"
    end_target
    return
  fi

  local issues=0 ignored=0 line entry_id host dev model status temp collected age reason
  while IFS=$'\t' read -r line; do
    [ -z "$line" ] && continue
    entry_id="$(printf '%s' "$line" | cut -f1)"
    host="$(printf '%s' "$line" | cut -f2)"
    dev="$(printf '%s' "$line" | cut -f3)"
    model="$(printf '%s' "$line" | cut -f4)"
    status="$(printf '%s' "$line" | cut -f5)"
    temp="$(printf '%s' "$line" | cut -f6)"
    collected="$(printf '%s' "$line" | cut -f7)"
    age="$(printf '%s' "$line" | cut -f8)"

    reason="$(ignore_reason "$host" "$dev")"
    if [ -n "$reason" ]; then
      note "忽略 $host/$dev: $reason"
      ignored=$((ignored+1))
      continue
    fi

    [ "$status" != "0" ] && { mark 2 "smart" "$host/$dev${model:+ $model} (device_status=$status)" "device.$entry_id.smart"; issues=$((issues+1)); }
    if [ -n "$temp" ] && [ "$temp" != "null" ]; then
      if   [ "$temp" -ge "$TEMP_FAIL_C" ]; then mark 2 "temp" "$host/$dev ${temp}°C${model:+ ($model)}" "device.$entry_id.temp"; issues=$((issues+1))
      elif [ "$temp" -ge "$TEMP_WARN_C" ]; then mark 1 "temp" "$host/$dev ${temp}°C${model:+ ($model)}" "device.$entry_id.temp"; issues=$((issues+1)); fi
    fi
    if [ -z "$collected" ]; then
      mark 1 "采集缺失" "$host/$dev 从未成功采集${model:+ ($model)}" "device.$entry_id.stale"
      issues=$((issues+1))
    elif [ -n "$age" ] && [ "$age" -ge "$STALE_WARN_DAYS" ]; then
      mark 1 "采集过期" "$host/$dev 上次采集 ${age} 天前${model:+ ($model)}" "device.$entry_id.stale"
      issues=$((issues+1))
    fi
  done < <(printf '%s\n' "$devices")

  local ignored_note=""
  [ "$ignored" -gt 0 ] && ignored_note=", 忽略 $ignored 块非物理盘"
  [ "$issues" -eq 0 ] && mark 0 "disks" "全部硬盘健康 (SMART 通过, 温度与采集时效正常${ignored_note})" "disks"
  emit_service_status "$TARGET_WORST" "$(jq -cn --arg url "$url" --argjson total "$total" --argjson active "$active" --argjson issues "$issues" --argjson ignored "$ignored" '{url:$url,totalDisks:$total,activeDisks:$active,issues:$issues,ignoredDisks:$ignored}')"
  end_target
}

main() {
  local names=()
  if [ "$#" -gt 0 ] && [ "$1" != "-" ]; then
    names=("$@")
  else
    [ -f "$INSTANCES_FILE" ] || { echo "缺少 $INSTANCES_FILE"; exit 2; }
    while IFS=$'\t' read -r n _; do
      case "$n" in ''|\#*) continue;; esac
      names+=("$n")
    done < "$INSTANCES_FILE"
  fi

  if [ "$FORMAT" = "jsonl" ]; then
    emit_event '{"schemaVersion":2,"type":"module_start","module":"scrutiny"}'
  else
    echo "Scrutiny 硬盘巡检 $(date '+%Y-%m-%d %H:%M:%S')"
  fi
  local n url
  for n in "${names[@]}"; do
    url="${SCRUTINY_URL:-$(url_of "$n")}"
    if [ -z "$url" ]; then
      begin_target "$n" ""
      mark 2 "api" "未在 instances.conf 中找到地址" "api"
      emit_service_status 2 "$(jq -cn --arg reason "missing_url" '{reason:$reason}')"
      TARGET_ERROR="collector_error"
      end_target
      continue
    fi
    check_instance "$n" "$url"
  done

  if [ "$FORMAT" = "jsonl" ]; then
    local module_status
    module_status="$(status_of "$WORST")"
    emit_event "$(jq -cn --arg status "$module_status" --argjson exit_code "$WORST" '{schemaVersion:2,type:"module_end",module:"scrutiny",status:$status,exitCode:$exit_code,error:null}')"
  else
    echo
    case "$WORST" in
      2) printf '%b\n' "${C_RED}结果: 存在 FAIL${C_RST}" ;;
      1) printf '%b\n' "${C_YEL}结果: 存在 WARN${C_RST}" ;;
      *) printf '%b\n' "${C_GRN}结果: 全部正常${C_RST}" ;;
    esac
  fi
  return "$WORST"
}

main "$@"
