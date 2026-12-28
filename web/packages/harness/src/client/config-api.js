/**
 * 巡检配置 Remote 的客户端解包层。
 *
 * `homelab/config-*` 各 endpoint 已登记在 `homelab-api.js` 白名单里；这里只把
 * RemoteResult（`{ok:true,value}` / `{ok:false,error}`）拆成值或异常，让组件与
 * projection store 一样只处理成功值或 Error。写操作只由驾驶舱 UI 触发。
 */
function unwrap(result, action) {
  if (!result || typeof result !== 'object') throw new Error(`${action}失败：Remote 未返回结果`)
  if (!result.ok) throw new Error(result.error?.message || `${action}失败`)
  return result.value
}

export function createConfigApi(api) {
  if (!api || typeof api.call !== 'function') throw new Error('创建配置 API 失败：缺少 Remote 客户端')
  return {
    async status() {
      return unwrap(await api.call('homelab/engine-status'), '读取恢复路径')
    },
    /** 当前 workspace 的 inventory 文本与来源信息。 */
    async read() {
      return unwrap(await api.call('homelab/config-read'), '读取配置')
    },
    /** 不落盘校验，返回 issues/changed/生成文件预览。 */
    async validate(yaml) {
      if (typeof yaml !== 'string') throw new Error('校验配置失败：yaml 必须是字符串')
      return unwrap(await api.call('homelab/config-validate', { yaml }), '校验配置')
    },
    /** 校验 → 原子写入 → 重生成目标清单 → 热重载；失败时抛错。 */
    async save(yaml, { baseVersion, baseSourceDigest, acknowledged } = {}) {
      if (typeof yaml !== 'string') throw new Error('保存配置失败：yaml 必须是字符串')
      return unwrap(await api.call('homelab/config-save', { yaml, baseVersion, baseSourceDigest, acknowledged }), '保存配置')
    },
    async history(beforeSequence) {
      return unwrap(await api.call('homelab/config-history', beforeSequence ? { beforeSequence } : {}), '读取历史')
    },
    async draft(request) {
      return unwrap(await api.call('homelab/config-draft', request), '读取草稿')
    }
  }
}
