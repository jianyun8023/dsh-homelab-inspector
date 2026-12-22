#!/usr/bin/env bash
# Derive the ordered check module list from inventory.yaml.
#
# This intentionally parses only the small, stable checks[] subset needed by
# the shell entrypoints; it does not attempt to be a general YAML parser.
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
INVENTORY="$REPO_ROOT/inventory.yaml"
CHECKS_DIR="$REPO_ROOT/checks"

if [ ! -r "$INVENTORY" ]; then
  echo "check module discovery failed: inventory.yaml is missing or unreadable: $INVENTORY (copy inventory.example.yaml or link your private site inventory)" >&2
  exit 1
fi

modules_file="$(mktemp "${TMPDIR:-/tmp}/nestwatch-check-modules.XXXXXX")" || {
  echo "check module discovery failed: cannot create temporary file" >&2
  exit 1
}
trap 'rm -f "$modules_file"' EXIT HUP INT TERM

if ! awk '
  function fail(message) {
    print "check module discovery failed: " message > "/dev/stderr"
    invalid = 1
  }
  function trim(value) {
    sub(/^[[:space:]]+/, "", value)
    sub(/[[:space:]]+$/, "", value)
    return value
  }
  function parse_inline(line,    body, parts, count, i, colon, key, value, module) {
    if (line !~ /^[[:space:]]*-[[:space:]]*\{/) {
      return 0
    }
    if (line !~ /\}[[:space:]]*(#.*)?$/) {
      fail("checks[] entry must end with '}'")
      return 1
    }
    body = line
    sub(/^[[:space:]]*-[[:space:]]*\{[[:space:]]*/, "", body)
    sub(/\}[[:space:]]*(#.*)?$/, "", body)
    count = split(body, parts, ",")
    for (i = 1; i <= count; i++) {
      colon = index(parts[i], ":")
      if (colon == 0) {
        continue
      }
      key = trim(substr(parts[i], 1, colon - 1))
      value = trim(substr(parts[i], colon + 1))
      if (key != "module") {
        continue
      }
      if (module != "") {
        fail("checks[] entry contains duplicate module fields")
        return 1
      }
      if (value !~ /^[a-z0-9-]+$/) {
        fail("invalid module name: " value)
        return 1
      }
      module = value
    }
    if (module == "") {
      fail("checks[] entry is missing module")
      return 1
    }
    if (seen[module]++) {
      fail("duplicate module: " module)
      return 1
    }
    modules[++module_count] = module
    return 1
  }
  function parse_block(line,    value) {
    if (line !~ /^[[:space:]]*-[[:space:]]*module:[[:space:]]*/) {
      return 0
    }
    value = line
    sub(/^[[:space:]]*-[[:space:]]*module:[[:space:]]*/, "", value)
    sub(/[[:space:]]+#.*$/, "", value)
    value = trim(value)
    if (value !~ /^[a-z0-9-]+$/) {
      fail("invalid module name: " value)
      return 1
    }
    if (seen[value]++) {
      fail("duplicate module: " value)
      return 1
    }
    modules[++module_count] = value
    return 1
  }
  {
    if ($0 ~ /^checks:[[:space:]]*$/) {
      if (found_checks) {
        fail("duplicate checks section")
      }
      found_checks = 1
      in_checks = 1
      next
    }
    if (in_checks && $0 ~ /^[^[:space:]][^:]*:/) {
      in_checks = 0
    }
    if (!in_checks) {
      next
    }
    if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) {
      next
    }
    if (parse_inline($0) || parse_block($0)) {
      next
    }
    if ($0 ~ /^[[:space:]]*-/) {
      fail("unsupported checks[] entry format: " $0)
      next
    }
    if ($0 !~ /^[[:space:]][[:space:]][[:space:]][[:space:]]/) {
      fail("invalid checks[] content: " $0)
    }
  }
  END {
    if (!found_checks) {
      fail("inventory.yaml has no checks section")
    }
    if (module_count == 0) {
      fail("checks[] must contain at least one module")
    }
    if (invalid) {
      exit 1
    }
    for (i = 1; i <= module_count; i++) {
      print modules[i]
    }
  }
' "$INVENTORY" >"$modules_file"; then
  exit 1
fi

while IFS= read -r module; do
  script="$CHECKS_DIR/$module/check.sh"
  if [ ! -f "$script" ]; then
    echo "check module discovery failed: inventory binds module '$module' but script is missing: $script" >&2
    exit 1
  fi
  if [ ! -x "$script" ]; then
    echo "check module discovery failed: inventory binds module '$module' but script is not executable: $script" >&2
    exit 1
  fi
done <"$modules_file"

cat "$modules_file"
