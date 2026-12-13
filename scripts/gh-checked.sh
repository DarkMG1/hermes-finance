#!/usr/bin/env bash
# Installed as ~/.local/bin/gh: in a Hermes checkout, or with -R/GH_REPO naming it, gh text must pass the personal-data check first.
set -euo pipefail
real=${GH_CHECKED_REAL:-/opt/homebrew/bin/gh}
top=$(git rev-parse --show-toplevel 2>/dev/null) || top=
outside=
if [ -n "$top" ] && [ -f "$top/scripts/check-personal-data.ts" ]; then
  checker=$top/scripts/gh-checked.ts
  [ -f "$checker" ] || { echo 'personal-data check: this checkout has no scripts/gh-checked.ts (merge the pipeline branch first)' >&2; exit 1; }
else
  # cheap filter; gh-checked.ts decides whether -R/--repo or GH_REPO really names the repo
  shopt -s nocasematch
  case "$* ${GH_REPO:-}" in *hermes-finance*) ;; *) exec "$real" "$@" ;; esac
  shopt -u nocasematch
  checker=$(dirname "$(realpath "$0")")/gh-checked.ts
  outside=1
fi
tmp=$(mktemp -d "${TMPDIR:-/tmp}/gh-checked.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
GH_CHECKED_REAL=$real GH_CHECKED_OUTSIDE=$outside GH_CHECKED_STDIN="$tmp/stdin" node "$checker" "$@" > "$tmp/args"
args=()
while IFS= read -r -d '' a; do args+=("$a"); done < "$tmp/args"
"$real" ${args[@]+"${args[@]}"}
