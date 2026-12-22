#!/usr/bin/env bash
set -eu

repo="$(cd "$(dirname "$0")/../.." && pwd)"
host="${NESTWATCH_DEPLOY_HOST:?set NESTWATCH_DEPLOY_HOST to the SSH alias of the deploy host}"
dir="${NESTWATCH_DEPLOY_DIR:?set NESTWATCH_DEPLOY_DIR to the remote runtime directory}"
docker_bin="${NESTWATCH_REMOTE_DOCKER:-/usr/local/bin/docker}"
remote_path="${NESTWATCH_REMOTE_PATH:-/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin}"
compose_file="$dir/compose.yml"
env_file="$dir/.env"
staged_compose="$dir/compose.yml.new"
staged_example="$dir/env.example.new"

ssh "$host" "mkdir -p '$dir'"

# 同步 Compose 文件
scp "$repo/web/docker-compose.yml" "$host:$staged_compose"
ssh "$host" "mv '$staged_compose' '$compose_file'"

# Phase 4 起只有 harness 一个服务：旧运行目录里的 docker-compose.desktop.yml
# 覆盖层不再同步，也不参与启动；远端已有副本不再被引用。

# 增补 .env 中缺失的键（取 example 默认值），不覆盖已有值
scp "$repo/web/deploy/harness.env.example" "$host:$staged_example"
ssh "$host" "
  touch '$env_file'
  while IFS= read -r line; do
    case \"\$line\" in ''|'#'*) continue ;; esac
    key=\"\${line%%=*}\"
    grep -q \"^\$key=\" '$env_file' || printf '%s\n' \"\$line\" >> '$env_file'
  done < '$staged_example'
  rm -f '$staged_example'
  chmod 600 '$env_file'
"

ssh "$host" "PATH='$remote_path' '$docker_bin' compose --env-file '$env_file' -f '$compose_file' up -d"
