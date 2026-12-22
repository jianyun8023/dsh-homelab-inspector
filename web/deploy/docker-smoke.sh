#!/usr/bin/env bash
# 生产 Compose 冒烟：单服务 harness（插件内采集引擎）+ 一次性 volume-init。
#
# 验证内容：
#   1. 镜像构建与 Compose 启动（非 root、只读根、cap_drop 保留）；
#   2. token 换取会话 Cookie 后可访问页面，Host 信任栅栏对未知 Host 返回 403；
#   3. 引擎真实状态：宿主进程启动时在 NESTWATCH_DATA_DIR 建立当前 schema 的新库
#      并从插件模板初始化工作区，发布 active 配置快照（读取引擎自己写的 DB）；
#   4. 验证运行时工具链（bash/ssh/kubectl/jq/curl/dig）与插件包内的巡检资源。
#
# 说明：`homelab/engine-status` 等 Typert Remote 只经 WebSocket `/api` 通道提供，
# 容器内没有可用的 HTTP RPC 入口，因此这里用引擎持久化状态作为“真实启动”的证据；
# Remote 契约本身由 packages/harness/test/collector/engine.test.js 覆盖。
set -eu
repo="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$repo"

node_version="$(awk -F'"' '/^node =/{print $2}' mise.toml)"
grep -q "^FROM node:${node_version}-" web/deploy/harness.Dockerfile

compose=(docker compose -p dsh-homelab-inspector-smoke -f web/docker-compose.yml -f web/docker-compose.build.yml)
smoke_bind_addr="${DOCKER_SMOKE_BIND_ADDR:-127.0.0.1}"
# 允许与已在运行的实例错开端口（例如本机已有 3080 上的生产栈）。
smoke_port="${DOCKER_SMOKE_PORT:-3080}"
smoke_url="http://${smoke_bind_addr}:${smoke_port}"
export HARNESS_PORT="$smoke_port"
export SSH_DIR="$repo/web/deploy/empty-ssh"
export KUBECONFIG_FILE="$repo/web/deploy/empty-kubeconfig"
export HARNESS_IMAGE=homelab-harness:0.1.0
export NESTWATCH_TRUSTED_HOSTS=harness.example.com
cleanup() { BIND_ADDR="$smoke_bind_addr" HARNESS_PORT="$smoke_port" "${compose[@]}" down -v >/dev/null 2>&1 || true; }
trap cleanup EXIT HUP INT TERM

# 读取引擎自己写的 SQLite 状态：schema 版本、active 配置快照与 run 计数。
read_engine_status() {
  "${compose[@]}" exec -T harness node -e '
const { DatabaseSync } = require("node:sqlite")
const fs = require("node:fs")
const database = "/data/nestwatch/collector.db"
if (!fs.existsSync(database)) {
  console.error(`引擎未创建数据库：${database}`)
  process.exit(1)
}
const db = new DatabaseSync(database, { readOnly: true })
try {
  const schema = db.prepare("SELECT max(version) AS version FROM schema_migrations").get()
  const schemaId = db.prepare("SELECT value FROM collector_metadata WHERE key = \u0027schema_id\u0027").get()
  const snapshot = db.prepare("SELECT version, digest, source_path, state FROM config_snapshots WHERE state = \u0027active\u0027 ORDER BY published_at DESC LIMIT 1").get()
  const runs = db.prepare("SELECT count(*) AS count FROM runs").get()
  if (!schemaId || schemaId.value !== "homelab-inspector" || !schema || schema.version !== 1) {
    console.error(`数据库 schema 不是 homelab-inspector v1：${JSON.stringify({ schemaId, schema })}`)
    process.exit(1)
  }
  if (!snapshot) {
    console.error("没有 active 配置快照：引擎未加载 inventory")
    process.exit(1)
  }
  console.log(JSON.stringify({ schemaId: schemaId.value, schemaVersion: schema.version, inventoryVersion: snapshot.version, inventoryPath: snapshot.source_path, runs: runs.count }))
} finally {
  db.close()
}
'
}

smoke() {
  export HARNESS_IMAGE="$1"
  BIND_ADDR="$smoke_bind_addr" HARNESS_PORT="$smoke_port" "${compose[@]}" up -d --wait

  # 0.3 的 token 与 Cookie 绑定到 dsh 启动时打印的 authority（容器网卡 IP:3080）。
  # 容器内用容器 IP 完成 token 交换与页面断言；host 侧只验证端口映射可达且未认证 401。
  host_code=""
  host_attempt=0
  while [ "$host_code" != "401" ]; do
    host_code="$(curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}' "${smoke_url}/" 2>/dev/null || true)"
    host_attempt=$((host_attempt + 1))
    if [ "$host_attempt" -ge 30 ]; then
      echo "宿主入口未在 30s 内就绪（最后状态：${host_code:-无响应}）" >&2
      return 1
    fi
    [ "$host_code" != "401" ] && sleep 1
  done

  token=""
  attempt=0
  while [ -z "$token" ]; do
    token="$(BIND_ADDR="$smoke_bind_addr" HARNESS_PORT="$smoke_port" "${compose[@]}" logs harness 2>/dev/null | grep -o 'token=[A-Za-z0-9_-]*' | head -1 | cut -d= -f2 || true)"
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 20 ]; then
      echo "harness 日志未输出访问 token" >&2
      return 1
    fi
    [ -z "$token" ] && sleep 1
  done

  container_ip="$("${compose[@]}" exec -T harness node -e 'const os=require("node:os"); for (const list of Object.values(os.networkInterfaces())) for (const item of list ?? []) if (item.family === "IPv4" && !item.internal) { console.log(item.address); process.exit(0) }' | tr -d '\r')"
  [ -n "$container_ip" ]

  http_result="$("${compose[@]}" exec -T harness sh -c "
    set -e
    curl -sS -c /tmp/smoke-cookies -H 'Host: ${container_ip}:3080' -o /dev/null -w 'token=%{http_code}\n' 'http://${container_ip}:3080/?token=${token}'
    curl -sS -b /tmp/smoke-cookies -H 'Host: ${container_ip}:3080' -o /dev/null -w 'page=%{http_code}\n' 'http://${container_ip}:3080/'
    curl -sS -H 'Host: attacker.invalid' -o /dev/null -w 'bad=%{http_code}\n' 'http://${container_ip}:3080/api/homelab/overview'
    curl -sS -H 'Host: harness.example.com' -o /dev/null -w 'trusted=%{http_code}\n' 'http://${container_ip}:3080/'
    rm -f /tmp/smoke-cookies
  ")"
  printf '%s\n' "$http_result" | grep -E '^token=3[0-9][0-9]$' >/dev/null
  printf '%s\n' "$http_result" | grep -F 'page=200' >/dev/null
  printf '%s\n' "$http_result" | grep -F 'bad=403' >/dev/null
  # 可信 Host 未被栅栏拒绝（401 仅因未带 Cookie），说明反向代理入口的 Host 放行正常。
  printf '%s\n' "$http_result" | grep -F 'trusted=401' >/dev/null

  # 引擎启动证据：当前 schema + 来自工作区的 active 快照（source_path 存相对路径）。
  status="$(read_engine_status)"
  printf '%s\n' "$status" | grep -F '"schemaId":"homelab-inspector","schemaVersion":1' >/dev/null
  printf '%s\n' "$status" | grep -F '"inventoryPath":"inventory.yaml"' >/dev/null
  printf '%s\n' "$status" | grep -F '"inventoryVersion":"inventory-v3-sha256-' >/dev/null

  # 非 root、只读根：uid 必须为 10002，根文件系统不可写。
  [ "$("${compose[@]}" exec -T harness id -u | tr -d '\r')" = 10002 ]
  if "${compose[@]}" exec -T harness sh -c 'touch /app/.smoke-write' >/dev/null 2>&1; then
    echo "只读根被破坏：/app 可写" >&2
    exit 1
  fi

  # 生产 preset 安全边界：容器内 dump 组合配置，危险工具必须 disabled。
  dump="$("${compose[@]}" exec -T harness node node_modules/@deepseek-ai/dsh/lib/bin.js --profile web --dump-config 2>/dev/null)"
  for tool in tool-bash tool-pwsh tool-jobs tool-fs tool-fs-search tool-subagent tool-agent-team agent-team; do
    if ! printf '%s\n' "$dump" | grep -A6 -F -- "- id: $tool" | grep -q 'disabled: true'; then
      echo "生产配置未禁用工具：$tool" >&2
      return 1
    fi
  done
  printf '%s\n' "$dump" | grep -q 'id: homelab-readonly'
  printf '%s\n' "$dump" | grep -q 'id: homelab-config-draft'
  if ! printf '%s\n' "$dump" | grep -A6 -F -- '- id: preset-chat' | grep -q 'disabled: true'; then
    echo "生产配置未禁用 preset-chat" >&2
    return 1
  fi

  # 定时和进程管理由 dsh-base 提供；巡检脚本只从插件包分发。
  printf '%s\n' "$dump" | grep -q '@deepseek-ai/cordis-plugin-timer'
  printf '%s\n' "$dump" | grep -q '@deepseek-ai/dsh-subprocess-local'
  "${compose[@]}" exec -T harness sh -c 'for bin in bash ssh kubectl jq curl dig node; do command -v "$bin" >/dev/null || { echo "缺少 $bin" >&2; exit 1; }; done'
  "${compose[@]}" exec -T harness sh -ec '
    test ! -e /app/checks
    test ! -e /app/inventory.yaml
    test -f resources/inventory.yaml
    test -x resources/check.sh
    test -x resources/checks/tplink/check.sh
    test -x resources/lib/check-jsonl.sh
    test -x scripts/tplink-collector.js
  '
  # 引擎 workspace 落在 collector-data 卷：脚本同步、用户配置与生成的 conf 都在这里。
  "${compose[@]}" exec -T harness test -f /data/nestwatch/workspace/inventory.yaml
  "${compose[@]}" exec -T harness grep -q 'schemaVersion: 3' /data/nestwatch/workspace/inventory.yaml
  "${compose[@]}" exec -T harness test -f /data/nestwatch/workspace/checks/openwrt/hosts.conf
  "${compose[@]}" exec -T harness grep -q 'GENERATED by inventory-gen' /data/nestwatch/workspace/checks/openwrt/hosts.conf

  # 引擎数据目录与 DSH_HOME 分别落在 collector-data 与 harness-data 卷。
  "${compose[@]}" exec -T harness test -w /data/nestwatch
  cleanup
}

BIND_ADDR="$smoke_bind_addr" "${compose[@]}" build
smoke homelab-harness:0.1.0

docker_arch="$(docker info --format '{{.Architecture}}')"
if [ "$docker_arch" != amd64 ] && [ "${DOCKER_SMOKE_SKIP_AMD64:-0}" != 1 ]; then
  docker buildx build --platform linux/amd64 --load -t homelab-harness:0.1.0-amd64 -f web/deploy/harness.Dockerfile .
  smoke homelab-harness:0.1.0-amd64
  echo "Docker smoke OK (native + linux/amd64；Host 信任栅栏 403 与引擎 schema 已通过)"
elif [ "$docker_arch" = amd64 ]; then
  echo "Docker smoke OK (native linux/amd64；Host 信任栅栏 403 与引擎 schema 已通过)"
else
  echo "Docker smoke OK (native only；linux/amd64 已按 DOCKER_SMOKE_SKIP_AMD64=1 跳过；Host 信任栅栏 403 与引擎 schema 已通过)"
fi
