# Node 版本必须与 ../../mise.toml 同步；docker-smoke.sh 会校验。
FROM node:24.24.0-bookworm-slim AS deps
RUN apt-get update && apt-get install -y --no-install-recommends build-essential python3 \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable && corepack prepare pnpm@11.7.0 --activate
WORKDIR /app/web
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml web/tsconfig.host.json ./
COPY web/packages/harness/package.json packages/harness/package.json
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
  pnpm install --frozen-lockfile --network-concurrency=4 --filter @homelab/harness...
COPY web/packages/harness packages/harness
# 构建阶段把巡检资源同步到插件包内，运行阶段仅复制该包。
COPY inventory.example.yaml check.sh /app/
COPY lib /app/lib
COPY checks /app/checks
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
  pnpm --filter @homelab/harness build \
  && pnpm --network-concurrency=4 --filter @homelab/harness deploy --prod /out/harness

# 采集引擎在宿主进程内执行 inventory 白名单巡检脚本，运行时镜像必须自带巡检工具链。
FROM node:24.24.0-bookworm-slim
ARG KUBECTL_VERSION=v1.34.1
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates curl dnsutils jq openssh-client \
  && arch="$(dpkg --print-architecture)" \
  && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl" \
  && chmod 0755 /usr/local/bin/kubectl \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 10001 homelab && useradd -u 10002 -g homelab -m harness \
  && mkdir -p /data /data/nestwatch /app /home/harness/.ssh /home/harness/.kube \
  && chown -R harness:homelab /data /home/harness
COPY web/deploy/ssh_config /etc/ssh/ssh_config.d/99-homelab.conf
# Harness 包（含插件内采集引擎与启动脚本）。
WORKDIR /app/web/packages/harness
COPY --from=deps /out/harness /app/web/packages/harness
USER harness
ENV DSH_HOME=/data \
    HOME=/home/harness \
    KUBECONFIG=/home/harness/.kube/config \
    NESTWATCH_DATA_DIR=/data/nestwatch
EXPOSE 3080
CMD ["node", "scripts/start-prod.js"]
