#!/usr/bin/env bash
# 扫描将要入库的文件，阻止站点数据与密钥进入公开仓库。
#
# 内置规则只覆盖通用模式：RFC 1918 私网地址与私钥头。真实主机名、域名等站点特征
# 不能写进本仓库，放在私有配置库的黑名单文件里（每行一个扩展正则，# 开头为注释），
# 通过 NESTWATCH_SITE_DENYLIST 指定后一并扫描。
#
# 用法：scripts/scan-site-data.sh   命中时列出文件与行号并以 1 退出。
set -u

repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo" || exit 2

builtin_patterns=(
  '(^|[^0-9.])10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}([^0-9]|$)'
  '(^|[^0-9.])172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}([^0-9]|$)'
  '(^|[^0-9.])192\.168\.[0-9]{1,3}\.[0-9]{1,3}([^0-9]|$)'
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
)

patterns_file="$(mktemp "${TMPDIR:-/tmp}/scan-site-data.XXXXXX")" || exit 2
files_file="$(mktemp "${TMPDIR:-/tmp}/scan-site-files.XXXXXX")" || exit 2
trap 'rm -f "$patterns_file" "$files_file"' EXIT
printf '%s\n' "${builtin_patterns[@]}" >"$patterns_file"

denylist="${NESTWATCH_SITE_DENYLIST:-}"
if [ -n "$denylist" ]; then
  if [ ! -r "$denylist" ]; then
    echo "scan-site-data: 无法读取 NESTWATCH_SITE_DENYLIST：$denylist" >&2
    exit 2
  fi
  grep -vE '^[[:space:]]*(#|$)' "$denylist" >>"$patterns_file"
fi

# 已跟踪与未跟踪但未被忽略的文件；锁文件里的版本号会误报为地址，不扫描。
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git ls-files -z --cached --others --exclude-standard
else
  find . -type f -not -path './.git/*' -not -path '*/node_modules/*' -print0
fi | while IFS= read -r -d '' file; do
  case "$file" in
    */pnpm-lock.yaml|pnpm-lock.yaml|mise.lock|*.webp|*.png|*.jpg) continue ;;
    # Go/TS 对拍基线使用合成的 10.42/10.43 地址；golden 输出只能由旧 Go 采集器重新生成，不改写。
    web/packages/harness/test/fixtures/collector-parity/*) continue ;;
  esac
  [ -f "$file" ] && printf '%s\0' "$file"
done >"$files_file"

hits="$(xargs -0 grep -nIE -f "$patterns_file" -- <"$files_file" 2>/dev/null)"
if [ -n "$hits" ]; then
  echo "scan-site-data: 发现疑似站点数据或密钥，公开仓库不得包含：" >&2
  printf '%s\n' "$hits" | cut -c1-200 >&2
  exit 1
fi
echo "scan-site-data OK ($(tr -cd '\0' <"$files_file" | wc -c | tr -d ' ') files)"
