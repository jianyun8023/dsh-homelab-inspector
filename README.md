# dsh-homelab-inspector

家庭实验室只读智能运维台：巡检脚本、状态采集、Web 界面、配置与文档。项目原名
NestWatch（巢巡），工作台入口和文档中仍沿用这个名字。

插件以 DeepSeek Harness（DSH）双端插件 `dsh-homelab-inspector` 分发。宿主内的
`CollectorEngine` 使用 DSH 的定时器和子进程服务执行只读巡检，状态与历史保存在 SQLite。
驾驶舱和只读 Agent 通过同一个 Typert 网关读取结果。插件只在 DSH 宿主中运行，没有容器部署，
也没有独立的采集服务；生产是 DSH Desktop 的 `desktop` profile。详见[插件安装与运行](web/README.md)、
[DSH Desktop 部署、备份、升级与回滚](docs/ops-deployment-backup-upgrade-rollback.md)
和[采集引擎 API](docs/collector-api.md)。

环境变量前缀 `NESTWATCH_*` 和数据目录名 `nestwatch`（`$DSH_HOME/nestwatch`）沿用原名。
0.5.1 起 npm 包名由 `@homelab/harness` 改为 `dsh-homelab-inspector`，从旧包切换的步骤见
[运行手册](docs/ops-deployment-backup-upgrade-rollback.md#35-从-homelabharness-切换)。

## 示例拓扑

仓库只提交虚构的示例清单 [`inventory.example.yaml`](inventory.example.yaml)：两个站点
（主站 / 异地站）通过 WireGuard 互联，地址使用 RFC 5737 文档网段，域名使用 `example.com`。

```text
主站 main 192.0.2.0/24
├── lab-router     192.0.2.1    OpenWrt 软路由（mosdns，WireGuard 到异地站）
├── lab-ap         192.0.2.3    TP-Link 无线 AP
├── lab-pve        192.0.2.10   Proxmox VE 宿主机，挂 UPS（NUT）
│   ├── CT 105 lab-dns     192.0.2.53  AdGuard Home
│   ├── lab-proxy          192.0.2.80  nginx 反代网关
│   ├── VM 101 lab-dsm     192.0.2.21  群晖 DSM
│   ├── VM 104 lab-desktop 192.0.2.40  开发桌面
│   └── VM 110 lab-nas     192.0.2.20  fnOS NAS
└── lab-hass       192.0.2.30   Home Assistant OS

异地站 edge 198.51.100.0/24, 203.0.113.0/24
├── edge-router    198.51.100.1   OpenWrt 软路由
├── edge-pve       198.51.100.10  Proxmox VE 宿主机（VM 201 k3s-gw、VM 202 k3s-node-1）
├── edge-hass      198.51.100.30  Home Assistant OS
├── k3s-gw         203.0.113.1    K3s 网关，DNAT 80/443 到 k3s-node-2
└── k3s 集群       203.0.113.0/24
    ├── k3s-node-1  203.0.113.11  控制节点
    ├── k3s-node-2  203.0.113.12  控制节点，入口流量落点
    └── k3s-node-3  203.0.113.13  存储节点，提供 NFS PVC
```

DNS 上游、集群入口和存储依赖都在 inventory 中用显式连线登记（`dns`、`ingress`、`storage`），
不按地址推断。

## 配置布局

真实站点配置不进入本仓库：

- 插件构建时，`scripts/sync-resources.js` 把 `inventory.example.yaml` 打包为默认模板
  `resources/inventory.yaml`，不打包 `checks/*/*.conf`。
- 在 DSH 中运行时，真实清单位于 `$DSH_HOME/nestwatch/workspace/inventory.yaml`（默认
  `~/.dsh/nestwatch/workspace/inventory.yaml`）：首次启动用模板初始化，
  之后由工作台「巡检配置」（`config-save`）维护，插件升级不覆盖。生成的 `checks/*/*.conf` 也在
  workspace；手写忽略规则 `checks/fnos/systemd-ignore.conf`、`checks/scrutiny/ignored-devices.conf`
  放在 workspace 对应目录，仓库只提供 `*.conf.example`。
- 在源码仓库运行根入口（`make check`、`./check.sh`、`mise run inventory-*`）时，把真实清单放到
  仓库根 `inventory.yaml`，再运行 `mise run inventory-write` 生成目标清单。两者都已被
  `.gitignore` 忽略。
- 真实 inventory、忽略规则与验证证据保存在私有配置库。

## 目录结构

| 路径                            | 说明                                       |
| ------------------------------- | ------------------------------------------ |
| [checks/openwrt/](checks/openwrt/README.md)   | OpenWrt 软路由健康巡检                     |
| [checks/proxmox-ve/](checks/proxmox-ve/README.md)           | Proxmox VE 宿主机健康巡检                  |
| [checks/fnos/](checks/fnos/README.md)         | fnOS NAS 健康巡检                          |
| [checks/dsm/](checks/dsm/README.md)           | 群晖 DSM 健康巡检                          |
| [checks/scrutiny/](checks/scrutiny/README.md) | Scrutiny 硬盘健康巡检（HTTP API）          |
| [checks/kubernetes/](checks/kubernetes/README.md)           | Kubernetes 集群（k3s）健康巡检             |
| [checks/adguard-home/](checks/adguard-home/README.md)           | DNS 服务器（AdGuard Home）健康巡检         |
| [checks/tplink/](checks/tplink/README.md)     | TP-LINK AP 本地 Web API 巡检               |
| [checks/nginx/](checks/nginx/README.md)   | nginx 反代网关健康巡检                     |
| [checks/home-assistant/](checks/home-assistant/README.md)         | Home Assistant OS 健康巡检                 |
| [checks/nut/](checks/nut/README.md)           | UPS 不间断电源（NUT）巡检                  |
| [web/](web/README.md)           | DSH 插件、采集引擎、运维工作台与安装说明 |

## 快速开始

需要 DSH 0.4.0-rc.1 或更新版本（`engines.dsh` 为 `>=0.4.0-rc.1`，不设上限）。推荐从 npm 安装，
以后可以直接在 DSH 的 **插件** 页更新。完全退出 DSH Desktop，用应用自带的 CLI 安装，再打开应用：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add dsh-homelab-inspector
```

也可以在 **插件 → 添加插件** 里输入 `dsh-homelab-inspector`。新版本发布后，插件页会显示「可更新」；
pnpm 默认要等新版本发布满一天才安装它（`minimumReleaseAge`）。安装后从「巢巡」进入工作台，
在「巡检配置」中把示例清单改成自己的站点。

不经过 npm 时，安装本仓库 GitHub Releases 页里的 tgz，
或在仓库根目录自己打包（产物为 `web/dist/dsh-homelab-inspector-<version>.tgz`），再用
`dsh plugin --profile desktop add <tgz>` 安装。从 tgz 安装的插件不会出现应用内更新。

```sh
mise install
mise run install
mise run build
mise run package    # 打包并检查打包内容
```

宿主机需要的命令行工具、SSH 与凭据、环境变量和升级步骤见
[运行手册](docs/ops-deployment-backup-upgrade-rollback.md)。

以下命令供在源码仓库单独验证巡检脚本时使用，会访问真实设备。先把真实清单放到仓库根并生成目标清单：

```sh
cp inventory.example.yaml inventory.yaml   # 按实际站点修改后再继续
mise run build                             # inventory-* 依赖构建产物

# inventory -> 模块目标清单（默认只预览；显式 --write 才改写 checks/*/*.conf）
mise run inventory-dry-run
mise run inventory-write
mise run inventory-check

make check                # 巡检全部 11 个模块（含 nginx、home-assistant、nut、tplink）
./check.sh                # 同上；始终执行全部模块并汇总最差退出码
./check.sh --format=jsonl # 全部模块的版本化 JSONL 事件流
make openwrt-check        # 巡检全部 OpenWrt 软路由
make proxmox-ve-check     # 巡检全部 PVE 宿主机
make fnos-check           # 巡检全部 fnOS NAS
make dsm-check            # 巡检全部群晖 DSM
make scrutiny-check       # 巡检全部 Scrutiny 实例
make kubernetes-check     # 巡检全部 Kubernetes 集群
make adguard-home-check   # 巡检全部 DNS 服务器
make nginx-check          # 巡检全部 nginx 反代网关
make home-assistant-check # 巡检全部 Home Assistant OS
make nut-check            # 巡检全部 UPS
make tplink-check         # 巡检全部 TP-LINK AP
```

## 约定

- 每个模块位于 `checks/<module>/`：`check.sh`（巡检脚本）+ `README.md`（文档）；目标清单
  `*.conf` 由 inventory 生成，不入库。
- 退出码统一：`0` 全部正常，`1` 有 WARN，`2` 有 FAIL 或目标不可达。
- 每个模块支持 `--format=jsonl`；文本模式、ANSI 与原有退出码保持不变。
- 远端 Shell 只读采集通过 `ssh <alias> 'sh -s'` 一次连接完成。TP-Link 本地 HTTP API 客户端随插件分发。
- 新增设备时先配置 SSH alias 或 Kubernetes context，再在工作台「巡检配置」中登记。源码仓库以仓库根
  `inventory.yaml` 生成目标清单。

## 定时巡检

DSH 加载插件后，每逢整点调度一次完整巡检。启动时若最近一小时没有有效结果，自动补跑一次。
保护来源另按 15 分钟刷新。无需配置系统 cron 或启动单独的采集服务。卸载插件时两类调度都会停止。
