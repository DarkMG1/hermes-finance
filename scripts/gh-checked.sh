#!/usr/bin/env bash
# Installed as ~/.local/bin/gh: inside a Hermes checkout, PR/issue/release text must pass the personal-data check first.
set -euo pipefail
real=/opt/homebrew/bin/gh
top=$(git rev-parse --show-toplevel 2>/dev/null) || exec "$real" "$@"
[ -f "$top/scripts/check-personal-data.ts" ] || exec "$real" "$@"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/gh-checked.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
GH_CHECKED_STDIN="$tmp/stdin" node "$top/scripts/gh-checked.ts" "$@" > "$tmp/args"
args=()
while IFS= read -r -d '' a; do args+=("$a"); done < "$tmp/args"
"$real" ${args[@]+"${args[@]}"}
