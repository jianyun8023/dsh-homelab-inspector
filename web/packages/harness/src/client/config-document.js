import { isAlias, isMap, isSeq, parseDocument, stringify } from 'yaml'
import { ARRAY_SECTIONS, normalizeModel } from './config-model.js'

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const record = value => value && typeof value === 'object' && !Array.isArray(value)

// 只检查表单需要的数据结构。业务校验由引擎统一执行，格式不匹配时仍可在原文里修复。
const scalars = row => record(row) && Object.values(row).every(v => v == null || typeof v !== 'object')
function editable(row) {
  if (!record(row)) return false
  for (const [key, value] of Object.entries(row)) {
    if (['components', 'cidrs'].includes(key)) {
      if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) return false
    } else if (['endpoints', 'included', 'excluded'].includes(key)) {
      if (!Array.isArray(value) || !value.every(scalars)) return false
    } else if (key === 'observability') {
      if (!record(value) || !Object.values(value).every(source => record(source) &&
        (source.selectors === undefined || Array.isArray(source.selectors) && source.selectors.every(scalars)))) return false
    } else if (key === 'params') {
      if (!record(value)) return false
      const { folders, ...rest } = value
      if (!scalars(rest) || (folders !== undefined && (!Array.isArray(folders) || !folders.every(v => typeof v === 'string')))) return false
    } else if (['access', 'retention'].includes(key)) {
      if (!scalars(value)) return false
    } else if (typeof value === 'object' && value !== null) return false
  }
  return true
}

export function readDraft(text) {
  const doc = parseDocument(text)
  if (doc.errors.length) throw new Error(doc.errors[0].message)
  const raw = doc.toJS({ maxAliasCount: 100 })
  const model = normalizeModel(raw)
  for (const key of ARRAY_SECTIONS) {
    if (raw[key] != null && (!Array.isArray(raw[key]) || !raw[key].every(editable))) {
      throw new Error(key + ' 应为对象列表，请在高级 YAML 中修正')
    }
  }
  return { doc, model }
}

// 用原文的字符位置修补草稿。先收集所有替换，再从文末开始应用，避免前面的修改移动后面的范围。
export function patchDraft(text, { doc, model }, next) {
  const edits = []
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lineStart = at => text.lastIndexOf('\n', at - 1) + 1
  const lineEnd = at => {
    const end = text.indexOf('\n', at)
    return end === -1 ? text.length : end + 1
  }
  const flow = value => stringify(value, { collectionStyle: 'flow', lineWidth: 0, blockQuote: false }).trimEnd()
  const manual = path => { throw new Error(path + ' 含有需要保留的 YAML 结构，请在高级 YAML 中编辑') }

  function patch(node, old, value, path) {
    if (same(old, value)) return
    if (!node?.range || node.anchor || node.tag || isAlias(node)) manual(path)
    const [start, end] = node.range
    const indent = ' '.repeat(start - lineStart(start))
    if (isMap(node) && record(value)) {
      const keys = new Set(node.items.map(pair => pair.key.value))
      const added = Object.keys(value).filter(key => !keys.has(key) && value[key] !== undefined &&
        !(path === '' && same(model[key], value[key])))
      const removed = node.items.filter(pair => value[pair.key.value] === undefined)
      if (!(node.flow && (added.length || removed.length)) && removed.length < node.items.length) {
        for (const { key, value: child } of node.items) {
          if (value[key.value] === undefined) {
            const from = lineStart(key.range[0])
            if (text.slice(from, key.range[0]).trim() || !child?.range) manual(path)
            edits.push([from, lineEnd(child.range[1] - 1), ''])
          } else patch(child, old[key.value], value[key.value], path ? path + '.' + key.value : key.value)
        }
        if (added.length) {
          const at = lineEnd(end - 1)
          const body = added.map(key => indent + flow(key) + ': ' + flow(value[key])).join(eol)
          edits.push([at, at, (text[at - 1] === '\n' ? '' : eol) + body + eol])
        }
        return
      }
    }
    if (isSeq(node) && Array.isArray(value) && (old.length === value.length || (!node.flow && value.length))) {
      // 不按显示顺序重排原文。通过保留下来的行识别删除，单独修补仍有变化的字段。
      let cursor = 0
      for (let i = 0; i < old.length; i++) {
        const item = node.items[i]
        const id = row => row?.jobId ?? row?.id
        if (old.length > value.length && (cursor === value.length ||
          (!same(old[i], value[cursor]) && old.slice(i + 1).some(row =>
            same(row, value[cursor]) || (id(row) != null && id(row) === id(value[cursor])))))) {
          if (!item?.range) manual(path)
          const from = lineStart(item.range[0])
          if (text.slice(from, item.range[0]).trim() !== '-') manual(path)
          edits.push([from, lineEnd(item.range[1] - 1), ''])
        } else {
          patch(item, old[i], value[cursor], path + '[' + cursor + ']')
          cursor++
        }
      }
      if (cursor < value.length) {
        const at = lineEnd(end - 1)
        const body = value.slice(cursor).map(item => stringify([item], { lineWidth: 0 })
          .trimEnd().split('\n').map(line => indent + line).join(eol)).join(eol)
        edits.push([at, at, (text[at - 1] === '\n' ? '' : eol) + body + eol])
      }
      return
    }
    const original = text.slice(start, end)
    if (original.includes('#') && (isSeq(node) || isMap(node))) manual(path)
    let replacement = flow(value)
    if (typeof value === 'string') {
      if (node.type === 'QUOTE_DOUBLE' || /[,\[\]{}]/.test(replacement) || value.includes('\n')) replacement = JSON.stringify(value)
      else if (node.type === 'QUOTE_SINGLE') replacement = "'" + value.replaceAll("'", "''") + "'"
    }
    if (original.endsWith('\n')) replacement += eol
    edits.push([start, end, replacement])
  }

  patch(doc.contents, model, next, '')
  let result = text
  for (const [start, end, value] of edits.sort((a, b) => b[0] - a[0])) {
    result = result.slice(0, start) + value + result.slice(end)
  }
  // 锚点、缩进与隐式类型可能改变其它字段，只有完整回读等价才接受表单修改。
  const canonical = obj => JSON.stringify(obj, (_, v) => record(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
  if (canonical(readDraft(result).model) !== canonical(next)) manual('本次修改')
  return result
}

// 显示有变化的行，只在预览时计算。不把整份站点清单复制到日志或外部服务。
export function lineChanges(original, draft) {
  const a = original.split('\n')
  const b = draft.split('\n')
  const rows = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; continue }
    const oldNext = a.indexOf(b[j], i + 1)
    const newNext = b.indexOf(a[i], j + 1)
    if (i < a.length && j < b.length && oldNext === -1 && newNext === -1) {
      rows.push('- ' + (i + 1) + '  ' + a[i++], '+ ' + (j + 1) + '  ' + b[j++])
    } else if (i < a.length && (newNext === -1 || (oldNext !== -1 && oldNext - i <= newNext - j))) {
      rows.push('- ' + (i + 1) + '  ' + a[i++])
    } else rows.push('+ ' + (j + 1) + '  ' + b[j++])
  }
  return rows.join('\n')
}
