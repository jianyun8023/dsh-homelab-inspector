#!/usr/bin/env bash
# 根入口（check.sh、Makefile、lib/check-modules.sh）测试：在临时工作区用替身脚本运行，
# 组件顺序与校验来自插件构建产物，因此需要先 mise run build。
set -eu

repo="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/inspector-check-entrypoints.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

mkdir -p "$tmp/lib" "$tmp/checks/openwrt" "$tmp/checks/proxmox-ve" "$tmp/checks/nut" "$tmp/web/packages"
cp "$repo/check.sh" "$tmp/check.sh"
cp "$repo/Makefile" "$tmp/Makefile"
cp "$repo/lib/check-modules.sh" "$tmp/lib/check-modules.sh"
chmod +x "$tmp/check.sh" "$tmp/lib/check-modules.sh"
# 组件推导使用仓库里已构建的插件。
ln -s "$repo/web/packages/harness" "$tmp/web/packages/harness"

write_inventory() {
  cat >"$tmp/inventory.yaml" <<YAML
schemaVersion: 3
sites:
  - { id: main, name: 主站, cidrs: [192.0.2.0/24] }
nodes:
  # 组件在 inventory 中的书写顺序与执行顺序无关：执行顺序由组件注册表决定。
  - { id: ups-host, name: UPS 主机, site: main, address: 192.0.2.30, components: [$1], x: 0, y: 0 }
  - { id: router, name: 路由器, site: main, address: 192.0.2.1, components: [openwrt], x: 0, y: 0 }
  - { id: hypervisor, name: 宿主机, site: main, address: 192.0.2.10, components: [proxmox-ve], x: 0, y: 0 }
edges: []
YAML
}
write_inventory nut

cat >"$tmp/checks/openwrt/check.sh" <<'SH'
#!/usr/bin/env bash
printf 'openwrt\n' >>"$ORDER_FILE"
printf 'openwrt\n'
exit 1
SH
cat >"$tmp/checks/proxmox-ve/check.sh" <<'SH'
#!/usr/bin/env bash
printf 'proxmox-ve\n' >>"$ORDER_FILE"
printf 'proxmox-ve\n'
exit 2
SH
cat >"$tmp/checks/nut/check.sh" <<'SH'
#!/usr/bin/env bash
printf 'nut\n' >>"$ORDER_FILE"
printf 'nut\n'
exit 0
SH
chmod +x "$tmp/checks"/*/check.sh

modules="$($tmp/lib/check-modules.sh)"
expected_modules="$(printf 'openwrt\nproxmox-ve\nnut')"
[ "$modules" = "$expected_modules" ]

# WARN/FAIL 不阻断后续组件，汇总最差退出码。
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
printf '%s\n' "$json_output" | grep -F 'proxmox-ve' >/dev/null

: >"$order"
make_output="$(ORDER_FILE="$order" make -s -C "$tmp" nut-check)"
[ "$make_output" = "nut" ]
[ "$(cat "$order")" = "nut" ]

expect_failure() {
  set +e
  output="$($tmp/lib/check-modules.sh 2>&1)"
  rc=$?
  set -e
  [ "$rc" = 1 ]
  printf '%s\n' "$output" | grep -F "$1" >/dev/null
  # 失败时不输出部分组件列表。
  ! printf '%s\n' "$output" | grep -qx 'openwrt'
}

mv "$tmp/inventory.yaml" "$tmp/inventory.missing.yaml"
expect_failure 'inventory.yaml is missing'
mv "$tmp/inventory.missing.yaml" "$tmp/inventory.yaml"

write_inventory future-module
expect_failure '声明了未登记的组件 future-module'

printf 'schemaVersion: 2\nchecks: []\n' >"$tmp/inventory.yaml"
expect_failure 'schemaVersion 必须为 3'

write_inventory nut
rm "$tmp/checks/nut/check.sh"
expect_failure '路径不存在：checks/nut/check.sh'

printf 'check entrypoint tests OK\n'
