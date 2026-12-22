#!/usr/bin/env bash
# marker-v2 carries target boundaries/times and explicit errors; text is only a note.
set -u

module="$1"
script="$2"
shift 2

tmp="$(mktemp "${TMPDIR:-/tmp}/homelab-check.XXXXXX")" || exit 2
trap 'rm -f "$tmp"' EXIT HUP INT TERM

NESTWATCH_CHECK_PROTOCOL=marker-v2 "$script" "$@" >"$tmp" 2>&1
rc=$?
case "$rc" in 0|1|2) ;; *) rc=2 ;; esac

awk -v module="$module" -v exit_code="$rc" '
function esc(s) {
  gsub(/\\/, "\\\\", s); gsub(/\"/, "\\\"", s)
  gsub(/\t/, "\\t", s); gsub(/\r/, "\\r", s); gsub(/\n/, "\\n", s)
  return s
}
function emit(type, fields) { print "{\"schemaVersion\":2,\"type\":\"" type "\",\"module\":\"" esc(module) "\"" fields "}" }
function rank(status) { return status == "fail" ? 2 : status == "warn" ? 1 : 0 }
function invalid_marker(message) {
  format_error="invalid_output"
  if (target != "") {
    emit("note", ",\"collectorTarget\":\"" esc(target) "\",\"message\":\"" esc(message) "\"")
    target_error="invalid_output"
    target_status="fail"
  }
  module_status="fail"
}
function emit_check(level, check_key, label, error, message,  status, check_id, seen_key) {
  if (target == "") { invalid_marker("check without active target"); return }
  status = level == "2" ? "fail" : level == "1" ? "warn" : "ok"
  check_id=module "." target "." check_key
  seen_key=target SUBSEP check_id
  if (seen[seen_key]++) { invalid_marker("duplicate checkId: " check_id); return }
  emit("check", ",\"collectorTarget\":\"" esc(target) "\",\"checkId\":\"" esc(check_id) "\",\"status\":\"" status "\",\"label\":\"" esc(label) "\",\"message\":\"" esc(message) "\"")
  checks++
  if (rank(status) > rank(target_status)) target_status=status
  if (rank(status) > rank(module_status)) module_status=status
  if (error != "" && target_error != "invalid_output") target_error=error
}
BEGIN { emit("module_start", ""); target=""; module_status="ok"; checks=0; format_error="" }
{
  line=$0
  count=split(line, marker, "\t")
  if (marker[1] == "NESTWATCH_TARGET_START_V2") {
    if (count != 3 || target != "" || marker[2] == "" || marker[3] == "") { invalid_marker("invalid target start marker"); next }
    target=marker[2]; target_status="ok"; target_error=""
    emit("target_start", ",\"collectorTarget\":\"" esc(target) "\",\"observedAt\":\"" esc(marker[3]) "\"")
    next
  }
  if (marker[1] == "NESTWATCH_TARGET_END_V2") {
    if (count != 3 || target == "" || marker[2] != target || marker[3] == "") { invalid_marker("invalid target end marker"); next }
    emit("target_end", ",\"collectorTarget\":\"" esc(target) "\",\"observedAt\":\"" esc(marker[3]) "\",\"status\":\"" target_status "\",\"error\":" (target_error == "" ? "null" : "\"" esc(target_error) "\"") )
    target=""
    next
  }
  if (marker[1] == "NESTWATCH_CHECK_V2") {
    if (count < 6 || marker[2] !~ /^[012]$/ || marker[3] == "" || marker[4] == "" || marker[6] == "" ||
        (marker[5] != "" && (marker[2] != "2" || marker[5] !~ /^(ssh_unreachable|collector_error|invalid_output)$/))) {
      invalid_marker("invalid check marker")
      next
    }
    message=marker[6]
    for (i=7; i<=count; i++) message=message "\t" marker[i]
    emit_check(marker[2], marker[3], marker[4], marker[5], message)
    next
  }
  if (line ~ /^NESTWATCH_/) { invalid_marker("unknown marker"); next }
  if (target != "" && line !~ /^$/ && line !~ /^结果:/) emit("note", ",\"collectorTarget\":\"" esc(target) "\",\"message\":\"" esc(line) "\"")
}
END {
  if (target != "") invalid_marker("missing target end marker")
  error = format_error
  if (error == "" && checks == 0) error="invalid_output"
  expected = rank(module_status)
  if (error == "" && expected != exit_code) error="exit_mismatch"
  if (error != "") { module_status="fail"; exit_code=2 }
  emit("module_end", ",\"status\":\"" module_status "\",\"exitCode\":" exit_code ",\"error\":" (error == "" ? "null" : "\"" error "\"") )
  if (error != "") exit 42
}' "$tmp"

adapter_rc=$?
[ "$adapter_rc" -eq 42 ] && exit 2
[ "$adapter_rc" -eq 0 ] || exit 2
exit "$rc"
