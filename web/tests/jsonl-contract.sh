#!/usr/bin/env bash
set -eu

repo="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/homelab-jsonl-test.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
export CHECK_OUTPUT_LIB="$repo/lib/check-output.sh"

stub="$tmp/check.sh"
cat >"$stub" <<'STUB'
#!/usr/bin/env bash
. "$CHECK_OUTPUT_LIB"
WORST=0
C_RED=""; C_YEL=""; C_GRN=""; C_RST=""
bump() { [ "$1" -gt "$WORST" ] && WORST="$1"; return 0; }
mark() { nestwatch_mark 14 "$@"; }
level="${LEVEL:-0}"
case "$level" in 0) tag='OK  '; rc=0;; 1) tag=WARN; rc=1;; *) tag=FAIL; rc=2;; esac
echo '测试巡检'
nestwatch_target_start 'target-一' ' (测试)'
mark "$level" '温度' '42°C，中文正常'
if [ "${UNREACHABLE:-0}" = 1 ]; then mark 2 ssh 'connection refused' ssh ssh_unreachable; rc=2; fi
if [ "${DUPLICATE:-0}" = 1 ]; then mark "$level" '温度' '重复'; fi
nestwatch_target_end 'target-一'
echo '结果: stub'
[ "${MISMATCH:-0}" = 1 ] && exit 0
exit "$rc"
STUB
chmod +x "$stub"

run_case() {
  expected="$1"; shift
  set +e
  output="$(env "$@" "$repo/lib/check-jsonl.sh" fake "$stub")"
  rc=$?
  set -e
  [ "$rc" = "$expected" ]
  printf '%s\n' "$output" | node -e '
    let raw=""; process.stdin.on("data",c=>raw+=c).on("end",()=>{
      const rows=raw.trim().split(/\n/).map(JSON.parse)
      if(rows.some(x=>x.schemaVersion!==2)) process.exit(1)
      if(rows.filter(x=>x.type==="target_start"||x.type==="target_end").some(x=>!x.observedAt?.endsWith("Z")||!Number.isFinite(Date.parse(x.observedAt)))) process.exit(1)
      if(!rows.some(x=>x.type==="check"&&x.message.includes("中文正常"))) process.exit(1)
      if(rows.at(-1).type!=="module_end") process.exit(1)
    })'
  printf '%s\n' "$output"
}

run_case 0 LEVEL=0 >/dev/null
run_case 1 LEVEL=1 >/dev/null
fail="$(run_case 2 LEVEL=2 UNREACHABLE=1)"
printf '%s\n' "$fail" | node -e 'let r="";process.stdin.on("data",c=>r+=c).on("end",()=>{let x=r.trim().split(/\n/).map(JSON.parse);if(!x.some(e=>e.type==="target_end"&&e.error==="ssh_unreachable"))process.exit(1)})'

duplicate="$(run_case 2 LEVEL=0 DUPLICATE=1)"
printf '%s\n' "$duplicate" | node -e '
  let r=""; process.stdin.on("data",c=>r+=c).on("end",()=>{
    const rows=r.trim().split(/\n/).map(JSON.parse)
    const targetEnd=rows.find(x=>x.type==="target_end")
    const moduleEnd=rows.at(-1)
    if(rows.filter(x=>x.type==="check").length!==1) process.exit(1)
    if(!rows.some(x=>x.type==="note"&&x.message.startsWith("duplicate checkId"))) process.exit(1)
    if(targetEnd.status!=="fail"||targetEnd.error!=="invalid_output") process.exit(1)
    if(moduleEnd.status!=="fail"||moduleEnd.exitCode!==2||moduleEnd.error!=="invalid_output") process.exit(1)
  })'

mismatch="$(run_case 2 LEVEL=2 MISMATCH=1)"
printf '%s\n' "$mismatch" | node -e 'let r="";process.stdin.on("data",c=>r+=c).on("end",()=>{const x=r.trim().split(/\n/).map(JSON.parse),m=x.at(-1);if(m.status!=="fail"||m.exitCode!==2||m.error!=="exit_mismatch")process.exit(1)})'

marker_stub="$tmp/marker-check.sh"
cat >"$marker_stub" <<'STUB'
#!/usr/bin/env bash
set -u
. "$CHECK_OUTPUT_LIB"
WORST=0
C_RED=""; C_YEL=""; C_GRN=""; C_DIM=""; C_RST=""
bump() { [ "$1" -gt "$WORST" ] && WORST="$1"; return 0; }
mark() { nestwatch_mark 14 "$@"; }
echo 'marker fixture'
nestwatch_target_start 'target-one' ' (fixture)'
mark 0 'disk /mnt/data' '69% 已用'
mark 0 'ha core' '2026.7.4 (boot 开启)' 'ha core'
mark 1 'ha core' '有可用更新' 'ha core update'
nestwatch_target_end 'target-one'
exit 1
STUB
chmod +x "$marker_stub"

set +e
marker="$(CHECK_OUTPUT_LIB="$repo/lib/check-output.sh" "$repo/lib/check-jsonl.sh" marker "$marker_stub")"
marker_rc=$?
set -e
[ "$marker_rc" = 1 ]
printf '%s\n' "$marker" | node -e '
  let raw=""; process.stdin.on("data",c=>raw+=c).on("end",()=>{
    const rows=raw.trim().split(/\n/).map(JSON.parse)
    const checks=rows.filter(x=>x.type==="check")
    if(!checks.some(x=>x.checkId==="marker.target-one.disk /mnt/data"&&x.label==="disk /mnt/data"&&x.message==="69% 已用")) process.exit(1)
    if(!checks.some(x=>x.checkId==="marker.target-one.ha core")) process.exit(1)
    if(!checks.some(x=>x.checkId==="marker.target-one.ha core update")) process.exit(1)
    if(rows.at(-1).status!=="warn"||rows.at(-1).exitCode!==1||rows.at(-1).error!==null) process.exit(1)
  })'

set +e
marker_text="$(CHECK_OUTPUT_LIB="$repo/lib/check-output.sh" "$marker_stub")"
marker_text_rc=$?
set -e
[ "$marker_text_rc" = 1 ]
printf '%s\n' "$marker_text" | grep -F 'disk /mnt/data 69% 已用' >/dev/null
if printf '%s\n' "$marker_text" | grep -q '^NESTWATCH_'; then exit 1; fi

# 真实巡检脚本在临时工作区运行：目标清单由示例 inventory 生成，不读写仓库里的 conf。
ws="$tmp/ws"
mkdir -p "$ws"
cp -R "$repo/check.sh" "$repo/lib" "$repo/checks" "$ws/"
find "$ws/checks" -type f -name '*.conf' -exec rm -f {} +
cp "$repo/inventory.example.yaml" "$ws/inventory.yaml"
node "$repo/web/packages/harness/scripts/inventory-gen.js" --repo-root "$ws" --write >/dev/null
grep -F "$(printf 'smart\thttps://smart.example.com')" "$ws/checks/scrutiny/instances.conf" >/dev/null
grep -F "$(printf 'lab-ap\t')" "$ws/checks/tplink/hosts.conf" >/dev/null

mkdir -p "$tmp/bin"
scrutiny_fixture="$tmp/scrutiny-summary.json"
cat >"$scrutiny_fixture" <<'JSON'
{"data":{"summary":{"entry-stale":{"device":{"host_id":"duplicate-host","device_name":"nvme0","model_name":"Disk A","device_status":0,"archived":false,"muted":false},"smart":{"temp":40,"collector_date":"2020-01-01T00:00:00Z"}},"entry-missing":{"device":{"host_id":"duplicate-host","device_name":"nvme0","model_name":"Disk B","device_status":0,"archived":false,"muted":false},"smart":{"temp":41,"collector_date":null}}}}}
JSON
cat >"$tmp/bin/curl" <<'SH'
#!/usr/bin/env sh
exec cat "$SCRUTINY_FIXTURE"
SH
chmod +x "$tmp/bin/curl"

set +e
scrutiny="$(PATH="$tmp/bin:$PATH" SCRUTINY_FIXTURE="$scrutiny_fixture" "$ws/checks/scrutiny/check.sh" --format=jsonl smart)"
scrutiny_rc=$?
set -e
[ "$scrutiny_rc" = 1 ]
printf '%s\n' "$scrutiny" | node -e '
  let raw=""; process.stdin.on("data",c=>raw+=c).on("end",()=>{
    const rows=raw.trim().split(/\n/).map(JSON.parse)
    const checks=rows.filter(x=>x.type==="check")
    const ids=checks.map(x=>x.checkId)
    if(new Set(ids).size!==ids.length) process.exit(1)
    if(!checks.some(x=>x.checkId.endsWith("device.entry-stale.stale")&&x.label==="采集过期")) process.exit(1)
    if(!checks.some(x=>x.checkId.endsWith("device.entry-missing.stale")&&x.label==="采集缺失"&&x.message.includes("从未成功采集"))) process.exit(1)
    const targetEnd=rows.find(x=>x.type==="target_end")
    const service=rows.find(x=>x.type==="service_status")
    const moduleEnd=rows.at(-1)
    if(!service||service.resourceId!=="smart"||service.collectorTarget!=="smart"||service.status!=="warn") process.exit(1)
    if(service.evidence.url!=="https://smart.example.com"||service.evidence.activeDisks!==2||service.evidence.issues!==2) process.exit(1)
    if(targetEnd.status!=="warn"||targetEnd.error!==null) process.exit(1)
    if(moduleEnd.type!=="module_end"||moduleEnd.status!=="warn"||moduleEnd.exitCode!==1||moduleEnd.error!==null) process.exit(1)
  })'

scrutiny_invalid_fixture="$tmp/scrutiny-invalid-summary.json"
cat >"$scrutiny_invalid_fixture" <<'JSON'
{"data":{"summary":{"entry-invalid":{"device":{"host_id":"broken-host","device_name":"sda","model_name":"Broken Date","device_status":0,"archived":false,"muted":false},"smart":{"temp":40,"collector_date":"not-a-date"}}}}}
JSON
set +e
scrutiny_invalid="$(PATH="$tmp/bin:$PATH" SCRUTINY_FIXTURE="$scrutiny_invalid_fixture" "$ws/checks/scrutiny/check.sh" --format=jsonl smart)"
scrutiny_invalid_rc=$?
set -e
[ "$scrutiny_invalid_rc" = 2 ]
printf '%s\n' "$scrutiny_invalid" | node -e '
  let raw=""; process.stdin.on("data",c=>raw+=c).on("end",()=>{
    const rows=raw.trim().split(/\n/).map(JSON.parse)
    const targetEnd=rows.find(x=>x.type==="target_end")
    const service=rows.find(x=>x.type==="service_status")
    const moduleEnd=rows.at(-1)
    if(!rows.some(x=>x.type==="check"&&x.checkId.endsWith(".payload")&&x.status==="fail")) process.exit(1)
    if(rows.some(x=>x.type==="check"&&x.checkId.endsWith(".disks"))) process.exit(1)
    if(!service||service.resourceId!=="smart"||service.status!=="fail"||service.evidence.reason!=="device_data_parse") process.exit(1)
    if(targetEnd.status!=="fail"||targetEnd.error!=="collector_error") process.exit(1)
    if(moduleEnd.status!=="fail"||moduleEnd.exitCode!==2||moduleEnd.error!==null) process.exit(1)
  })'

scrutiny_invalid_summary_fixture="$tmp/scrutiny-invalid-summary-shape.json"
cat >"$scrutiny_invalid_summary_fixture" <<'JSON'
{"data":{"summary":[]}}
JSON
set +e
scrutiny_invalid_summary="$(PATH="$tmp/bin:$PATH" SCRUTINY_FIXTURE="$scrutiny_invalid_summary_fixture" "$ws/checks/scrutiny/check.sh" --format=jsonl smart)"
scrutiny_invalid_summary_rc=$?
set -e
[ "$scrutiny_invalid_summary_rc" = 2 ]
printf '%s\n' "$scrutiny_invalid_summary" | node -e '
  let raw=""; process.stdin.on("data",c=>raw+=c).on("end",()=>{
    const rows=raw.trim().split(/\n/).map(JSON.parse)
    const service=rows.find(x=>x.type==="service_status")
    if(!service||service.resourceId!=="smart"||service.status!=="fail"||service.evidence.reason!=="invalid_summary") process.exit(1)
  })'

cat >"$tmp/bin/curl" <<'SH'
#!/usr/bin/env sh
if [ "${SCRUTINY_CURL_FAIL:-0}" = 1 ]; then exit 7; fi
exec cat "$SCRUTINY_FIXTURE"
SH
chmod +x "$tmp/bin/curl"
set +e
scrutiny_unreachable="$(PATH="$tmp/bin:$PATH" SCRUTINY_FIXTURE="$scrutiny_fixture" SCRUTINY_CURL_FAIL=1 "$ws/checks/scrutiny/check.sh" --format=jsonl smart)"
scrutiny_unreachable_rc=$?
set -e
[ "$scrutiny_unreachable_rc" = 2 ]
printf '%s\n' "$scrutiny_unreachable" | node -e '
  let raw=""; process.stdin.on("data",c=>raw+=c).on("end",()=>{
    const rows=raw.trim().split(/\n/).map(JSON.parse)
    const service=rows.find(x=>x.type==="service_status")
    if(!service||service.resourceId!=="smart"||service.status!=="fail"||service.evidence.reason!=="unreachable"||service.evidence.curlExitCode!==7) process.exit(1)
  })'

set +e
scrutiny_missing_url="$(PATH="$tmp/bin:$PATH" "$ws/checks/scrutiny/check.sh" --format=jsonl unknown-scrutiny-target)"
scrutiny_missing_url_rc=$?
set -e
[ "$scrutiny_missing_url_rc" = 2 ]
printf '%s\n' "$scrutiny_missing_url" | node -e '
  let raw=""; process.stdin.on("data",c=>raw+=c).on("end",()=>{
    const rows=raw.trim().split(/\n/).map(JSON.parse)
    const service=rows.find(x=>x.type==="service_status")
    if(!service||service.resourceId!=="unknown-scrutiny-target"||service.status!=="fail"||service.evidence.reason!=="missing_url") process.exit(1)
  })'

set +e
scrutiny_text="$(PATH="$tmp/bin:$PATH" SCRUTINY_FIXTURE="$scrutiny_fixture" "$ws/checks/scrutiny/check.sh" smart)"
scrutiny_text_rc=$?
set -e
[ "$scrutiny_text_rc" = 1 ]
printf '%s\n' "$scrutiny_text" | grep -F '结果: 存在 WARN' >/dev/null
if printf '%s\n' "$scrutiny_text" | grep -q 'service_status'; then exit 1; fi

tplink_collector="$tmp/bin/nestwatch-tplink"
cat >"$tplink_collector" <<'SH'
#!/usr/bin/env sh
printf '%b\n' \
  'MODEL=TL-EXAMPLE-AP' \
  'HW=1.0' \
  'FW=1.0.10' \
  'CLIENTS_TOTAL=4' \
  'WIRED=1' \
  'WIFI_2G=1' \
  'WIFI_5G=1' \
  'GUEST=1' \
  'UNKNOWN=0' \
  'CLIENT=AA:00	192.0.2.10	wired-host	wired	-	-' \
  'CLIENT=BB:00	192.0.2.11	phone	2.4G	123	brand=Apple;type=phone;os=iOS;model=iPhone' \
  'CLIENT=CC:00	192.0.2.12	tablet	5G	-	-' \
  'CLIENT=DD:00\t192.0.2.13\tguest-phone\tguest\t-\t-' \
  'INFO_V1\tdevice.name\tFixtureAP' \
  'CLIENT_DETAIL_V1\tBB:00\tipv6=2001:db8::1\tssid=FixtureWiFi\tonline=1' \
  'COLLECT_DONE=1'
SH
chmod +x "$tplink_collector"

tplink="$(NESTWATCH_TPLINK_COLLECTOR="$tplink_collector" NESTWATCH_TPLINK_PASSWORD=fixture "$ws/checks/tplink/check.sh" --format=jsonl lab-ap)"
printf '%s\n' "$tplink" | node -e '
  let raw=""; process.stdin.on("data",c=>raw+=c).on("end",()=>{
    const rows=raw.trim().split(/\n/).map(JSON.parse)
    const checks=rows.filter(x=>x.type==="check")
    if(checks.map(x=>x.checkId).join(",")!=="tplink.lab-ap.api,tplink.lab-ap.clients") process.exit(1)
    if(!checks.some(x=>x.checkId.endsWith(".clients")&&x.message==="4 台 (有线 1 / 2.4G 1 / 5G 1) / 访客 1")) process.exit(1)
    if(!rows.some(x=>x.type==="note"&&x.message.includes("firmware: TL-EXAMPLE-AP"))) process.exit(1)
    if(!rows.some(x=>x.type==="note"&&x.message.includes("brand=Apple;type=phone;os=iOS;model=iPhone"))) process.exit(1)
    if(!rows.some(x=>x.type==="note"&&x.message.includes("device.name: FixtureAP"))) process.exit(1)
    if(!rows.some(x=>x.type==="note"&&x.message.includes("client-detail: BB:00"))) process.exit(1)
    if(rows.at(-1).status!=="ok"||rows.at(-1).exitCode!==0) process.exit(1)
  })'

set +e
tplink_missing="$(NESTWATCH_TPLINK_COLLECTOR="$tplink_collector" NESTWATCH_TPLINK_PASSWORD= "$ws/checks/tplink/check.sh" --format=jsonl lab-ap)"
tplink_missing_rc=$?
set -e
[ "$tplink_missing_rc" = 2 ]
printf '%s\n' "$tplink_missing" | node -e '
  let raw=""; process.stdin.on("data",c=>raw+=c).on("end",()=>{
    const rows=raw.trim().split(/\n/).map(JSON.parse)
    const check=rows.find(x=>x.type==="check")
    if(check?.checkId!=="tplink.lab-ap.api"||check.status!=="fail"||check.message!=="缺少凭据配置") process.exit(1)
    if(rows.at(-1).status!=="fail"||rows.at(-1).exitCode!==2) process.exit(1)
  })'

echo 'JSONL contract smoke OK'
