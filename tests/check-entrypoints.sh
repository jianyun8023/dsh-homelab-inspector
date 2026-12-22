#!/usr/bin/env bash
set -eu

repo="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/nestwatch-check-entrypoints.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

mkdir -p "$tmp/lib" "$tmp/checks/alpha" "$tmp/checks/beta" "$tmp/checks/gamma"
cp "$repo/check.sh" "$tmp/check.sh"
cp "$repo/Makefile" "$tmp/Makefile"
cp "$repo/lib/check-modules.sh" "$tmp/lib/check-modules.sh"
chmod +x "$tmp/check.sh" "$tmp/lib/check-modules.sh"

cat >"$tmp/inventory.yaml" <<'YAML'
schemaVersion: 2
checks:
  - { module: beta, conf: checks/beta/targets.conf, targets: [] }
  - module: alpha
    conf: checks/alpha/targets.conf
    targets: []
  - { module: gamma, conf: checks/gamma/targets.conf, targets: [] }
YAML

for module in alpha beta gamma; do
  : >"$tmp/checks/$module/targets.conf"
done

cat >"$tmp/checks/alpha/check.sh" <<'SH'
#!/usr/bin/env bash
printf 'alpha\n' >>"$ORDER_FILE"
printf 'alpha\n'
exit 1
SH
cat >"$tmp/checks/beta/check.sh" <<'SH'
#!/usr/bin/env bash
printf 'beta\n' >>"$ORDER_FILE"
printf 'beta\n'
exit 2
SH
cat >"$tmp/checks/gamma/check.sh" <<'SH'
#!/usr/bin/env bash
printf 'gamma\n' >>"$ORDER_FILE"
printf 'gamma\n'
exit 0
SH
chmod +x "$tmp/checks"/*/check.sh

modules="$($tmp/lib/check-modules.sh)"
expected_modules="$(printf 'beta\nalpha\ngamma')"
[ "$modules" = "$expected_modules" ]

order="$tmp/order"
set +e
text_output="$(ORDER_FILE="$order" "$tmp/check.sh")"
text_rc=$?
set -e
[ "$text_rc" = 2 ]
[ "$(cat "$order")" = "$expected_modules" ]
printf '%s\n' "$text_output" | grep -F '全量汇总: 1 OK, 1 WARN, 1 FAIL' >/dev/null

: >"$order"
set +e
json_output="$(ORDER_FILE="$order" "$tmp/check.sh" --format=jsonl)"
json_rc=$?
set -e
[ "$json_rc" = 2 ]
[ "$(cat "$order")" = "$expected_modules" ]
printf '%s\n' "$json_output" | grep -F 'beta' >/dev/null

: >"$order"
make_output="$(ORDER_FILE="$order" make -s -C "$tmp" gamma-check)"
[ "$make_output" = "gamma" ]
[ "$(cat "$order")" = "gamma" ]

mv "$tmp/inventory.yaml" "$tmp/inventory.missing.yaml"
set +e
missing_inventory_output="$($tmp/lib/check-modules.sh 2>&1)"
missing_inventory_rc=$?
set -e
[ "$missing_inventory_rc" = 1 ]
printf '%s\n' "$missing_inventory_output" | grep -F 'inventory.yaml is missing' >/dev/null
mv "$tmp/inventory.missing.yaml" "$tmp/inventory.yaml"

cat >"$tmp/inventory.yaml" <<'YAML'
schemaVersion: 2
checks:
  - { conf: checks/beta/targets.conf, targets: [] }
YAML
set +e
malformed_output="$($tmp/lib/check-modules.sh 2>&1)"
malformed_rc=$?
set -e
[ "$malformed_rc" = 1 ]
printf '%s\n' "$malformed_output" | grep -F 'missing module' >/dev/null

cat >"$tmp/inventory.yaml" <<'YAML'
schemaVersion: 2
checks:
  - { module: beta, conf: checks/beta/targets.conf, targets: [] }
  - module: alpha
    conf: checks/alpha/targets.conf
    targets: []
  - { module: gamma, conf: checks/gamma/targets.conf, targets: [] }
YAML

sed 's/module: beta/module: missing/' "$tmp/inventory.yaml" >"$tmp/inventory.bad.yaml"
mv "$tmp/inventory.bad.yaml" "$tmp/inventory.yaml"
set +e
missing_output="$($tmp/lib/check-modules.sh 2>&1)"
missing_rc=$?
set -e
[ "$missing_rc" = 1 ]
printf '%s\n' "$missing_output" | grep -F "script is missing" >/dev/null

printf 'check entrypoint tests OK\n'
