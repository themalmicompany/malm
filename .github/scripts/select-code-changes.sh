#!/usr/bin/env bash
# Prints run=true|false for $GITHUB_OUTPUT: false only when a pull request changes
# nothing outside docs/site/** and *.md. Usage: select-code-changes.sh EVENT BASE HEAD
set -uo pipefail
event=${1:-} base=${2:-} head=${3:-}
[ "$event" = pull_request ] || { echo run=true; exit 0; }
# Fail open: an unreadable or empty diff runs everything.
files=$(git diff --name-only --no-renames "$base...$head") || { echo run=true; exit 0; }
[ -n "$files" ] || { echo run=true; exit 0; }
if grep -qv -E '^docs/site/|\.md$' <<<"$files"; then echo run=true; else echo run=false; fi
