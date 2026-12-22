# Scrutiny 硬盘监控巡检

通过 Scrutiny 的 HTTP API（`/api/summary`）做硬盘健康巡检，
与其他模块的 SSH 方式不同，本模块直接读 Scrutiny 集中采集的数据。

## 实例清单

| 名称 | 地址 | 说明 |
| --- | --- | --- |
| `smart` | https://smart.example.com | 运行在 k3s 上，汇总各主机 collector 上报的硬盘（示例） |

`instances.conf`（格式：`<名称>\t<地址>`）由 inventory 的 `checks[scrutiny].targets` 和服务
endpoint 生成，不入库。

## 用法

```sh
./checks/scrutiny/check.sh            # 巡检全部实例
./checks/scrutiny/check.sh smart      # 只巡检指定实例
make scrutiny-check       # 等价于全部巡检
```

依赖：`curl`、`jq`。退出码：`0` 全部正常，`1` 有 WARN，`2` 有 FAIL 或实例不可达。

## 检查项

| 项目 | 说明 | 默认阈值 |
| --- | --- | --- |
| api | 实例可达性与设备统计（归档/静默设备不计入） | 不可达即 FAIL |
| smart | 每块盘的 Scrutiny 判定（device_status） | 非 0 即 FAIL |
| temp | 盘温 | >= 60°C WARN，>= 75°C FAIL |
| 采集过期 | collector 数据时效 | 超过 1 天未更新为 WARN |

阈值可用环境变量覆盖：`TEMP_WARN_C`、`TEMP_FAIL_C`、`STALE_WARN_DAYS`、`CURL_TIMEOUT`。
临时巡检其他地址：`SCRUTINY_URL=https://x ./checks/scrutiny/check.sh -`。

不提供有效物理 SMART 的虚拟设备按 `host_id + device_name` 维护在 `ignored-devices.conf`
（格式 `<host_id>\t<device_name>\t<原因>`），只跳过明确列出的设备，不影响同名物理盘。该文件不入库：
仓库只提供 [ignored-devices.conf.example](ignored-devices.conf.example)，运行时放在 workspace 的
`checks/scrutiny/` 下，本地运行时放在本目录。

开发时使用 [Staros-Labs/scrutiny](https://github.com/Staros-Labs/scrutiny) 分支。
Hub/Spoke 部署中的 Web 与 collector 必须使用同一发布版本；Scrutiny 自身的 Docker 镜像固定为
GHCR 上 `starosdev/scrutiny` 的 `<版本>-web` / `<版本>-collector` 标签，裸机二进制按发布页的
`SHA256SUMS.txt` 校验后再替换。若所有 collector 同时停止更新，先比较服务端与 collector
的 `--version` 输出，再检查 Agent 日志中的 API/JSON 兼容错误。

## 数据质量注意事项

- 宿主侧 collector 只能看到尚未直通给来宾的磁盘；直通后由来宾持有控制器，宿主采集结果受设备可见性和枚举顺序影响。
- fnOS 自带的 Scrutiny collector 可能因 smartctl JSON 字段类型不兼容（如 `smart_support` 为 object）
  而上传失败，此时站点中的 fnOS 记录是旧数据，当前硬盘健康以 `checks/fnos/check.sh` 或来宾内
  `smartctl` 为准。
- API 中可能存在同一设备的多条旧记录，以及 collector date 为空的记录。NestWatch 以 Scrutiny 设备
  UUID 区分这些记录，并将空时间明确显示为“从未成功采集”；这些记录会保持 WARN，直至修复 collector、
  归档旧设备并保留当前设备对应的记录。

处理 fnOS 采集问题时，优先升级/修复 collector 与 smartctl 7.5 JSON 的兼容性；不要仅通过提高 `STALE_WARN_DAYS` 隐藏告警。
