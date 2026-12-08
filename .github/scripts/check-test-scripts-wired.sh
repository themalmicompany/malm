#!/usr/bin/env bash
# Fails when a .github/scripts/test-*.sh self-check is not run by any workflow:
# an unrun test passes CI without checking anything.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
missing=0
for script in .github/scripts/test-*.sh; do
  [ -e "$script" ] || continue
  if ! grep -rqF -- "$script" .github/workflows; then
    echo "error: TEST_SCRIPT_NOT_RUN: $script is not called by any workflow in .github/workflows. Add a step that runs it." >&2
    missing=1
  fi
done
exit "$missing"
