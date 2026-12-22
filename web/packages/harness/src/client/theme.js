import * as React from 'react'

// 驾驶舱配色跟随宿主主题：宿主 ThemeRuntime 持有 light/dark/system 偏好并解析
// system，插件只消费解析后的 'light' | 'dark'。宿主服务缺失时（独立 dev 场景）
// 退回 prefers-color-scheme。
export const NwSchemeContext = React.createContext('dark')

export function useNwScheme() {
  return React.useContext(NwSchemeContext)
}

export function createSchemeStore(ctx) {
  let scheme = 'dark'
  const listeners = new Set()
  const set = (value) => {
    const next = value === 'light' ? 'light' : 'dark'
    if (next === scheme) return
    scheme = next
    for (const listener of listeners) listener()
  }
  if (ctx.theme) {
    set(ctx.theme.getTheme().active.colorScheme)
    ctx.on('theme/change', (snapshot) => set(snapshot.active.colorScheme))
  } else if (typeof matchMedia === 'function') {
    const media = matchMedia('(prefers-color-scheme: light)')
    set(media.matches ? 'light' : 'dark')
    const onChange = (event) => set(event.matches ? 'light' : 'dark')
    media.addEventListener('change', onChange)
    ctx.effect(() => () => media.removeEventListener('change', onChange))
  }
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getScheme: () => scheme
  }
}
