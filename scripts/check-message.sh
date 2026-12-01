#!/usr/bin/env bash
# Checks a PR body or release notes file for personal data before gh pr create / gh release create.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: scripts/check-message.sh <file>" >&2; exit 2; }
exec node "$(dirname "$0")/check-personal-data.ts" --message "$1"
