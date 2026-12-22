/**
 * 读取引擎状态的客户端封装。
 *
 * Typert Remote 返回 `RemoteResult`（`{ ok: true, value }` / `{ ok: false, error }`），
 * 设置页需要的是裸 `EngineStatus`；失败必须抛出，不能把 `{ ok: false }` 当成状态展示。
 */
export function createEngineStatusLoader(api) {
  return async () => {
    const result = await api.call('homelab/engine-status')
    if (!result || result.ok !== true) {
      throw new Error(result?.error?.message || '读取引擎状态失败')
    }
    return result.value
  }
}
