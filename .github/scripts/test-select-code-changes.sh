#!/usr/bin/env bash
# Self-check for select-code-changes.sh in a scratch repo. Run: .github/scripts/test-select-code-changes.sh
set -euo pipefail
script=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)/select-code-changes.sh
repo=$(mktemp -d)
trap 'rm -rf "$repo"' EXIT
cd "$repo"
git init -q -b main
git config user.email t@example.com
git config user.name t
mkdir -p docs/site apps/cli docs/architecture
echo a > README.md
echo a > apps/cli/index.ts
git add -A && git commit -qm base
base=$(git rev-parse HEAD)

# change_and_select EVENT FILE...: commits the files on top of base, prints the selection.
change_and_select() {
  local event=$1; shift
  git checkout -q "$base"
  for f in "$@"; do mkdir -p "$(dirname "$f")"; echo "$RANDOM" >> "$f"; done
  git add -A && git commit -qm change
  "$script" "$event" "$base" HEAD
}
expect() { # name expected actual
  [ "$2" = "$3" ] || { printf 'FAIL %s: want %s got %s\n' "$1" "$2" "$3" >&2; exit 1; }
  printf 'ok: %s\n' "$1"
}
expect 'docs/site only' run=false "$(change_and_select pull_request docs/site/a.mdx docs/site/b/c.png)"
expect 'markdown anywhere' run=false "$(change_and_select pull_request README.md apps/cli/NOTES.md)"
expect 'code only' run=true "$(change_and_select pull_request apps/cli/index.ts)"
expect 'mixed docs and code' run=true "$(change_and_select pull_request docs/site/a.mdx apps/cli/index.ts)"
expect 'non-site docs file' run=true "$(change_and_select pull_request docs/architecture/diagram.png)"
expect 'push runs all' run=true "$(change_and_select push README.md)"
expect 'schedule runs all' run=true "$(change_and_select schedule README.md)"
expect 'empty diff fails open' run=true "$(git checkout -q "$base" && "$script" pull_request "$base" HEAD)"
expect 'bad ref fails open' run=true "$("$script" pull_request deadbeef HEAD 2>/dev/null)"
git checkout -q "$base"
mkdir -p docs/site
git mv apps/cli/index.ts docs/site/index.md
git commit -qm rename
expect 'code renamed into docs' run=true "$("$script" pull_request "$base" HEAD)"
