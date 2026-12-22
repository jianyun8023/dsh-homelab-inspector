#!/usr/bin/env bash
# 输出 inventory.yaml 推导出的巡检组件，按执行顺序每行一个。
#
# 推导与校验和插件引擎是同一份实现（组件注册表 + inventory 校验），因此需要先构建插件：
#   mise run build
# 校验失败时显式报错并以 1 退出，不输出部分结果。
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
INVENTORY="$REPO_ROOT/inventory.yaml"
GENERATOR="$REPO_ROOT/web/packages/harness/scripts/inventory-gen.js"

if [ ! -r "$INVENTORY" ]; then
  echo "check module discovery failed: inventory.yaml is missing or unreadable: $INVENTORY (copy inventory.example.yaml or link your private site inventory)" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "check module discovery failed: node is not available (run through mise)" >&2
  exit 1
fi
if [ ! -f "$GENERATOR" ]; then
  echo "check module discovery failed: missing $GENERATOR" >&2
  exit 1
fi

if ! modules="$(node "$GENERATOR" --repo-root "$REPO_ROOT" --modules 2>&1)"; then
  printf 'check module discovery failed: %s\n' "${modules#inventory-gen: }" >&2
  exit 1
fi
printf '%s\n' "$modules"
