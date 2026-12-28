/**
 * 把 esbuild 产物包进 DSH Browser Bundle 的模块加载器。
 *
 * 注意：不能给产物逐行加缩进。esbuild 输出里可能包含跨行模板字符串，
 * 加缩进会改变字符串内容（yaml 解析器会因此构造出错误的正则并卡死）。
 * 这里必须原样拼接产物。
 */
export function wrapClientBundle(bundled) {
  return `window.__ModuleLoader__.load({
  id: "dsh-homelab-inspector",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
${bundled}
    return module.exports;
  }
});
`
}
