#!/usr/bin/env bash
# Pre-release real-server job (FOUND-418). Needs Docker (6 GiB or more) and no secrets or model keys.
# A fresh `malm server up` with no provider key, then the same server upgraded in place with
# placeholder keys, so the controller and sealed runtime exist and preparation can run. A placeholder
# is a fixed string that no provider accepts: no trial ever reaches a model, and every execution is
# cancelled once its preparation has finished. Every file in checks/ then runs in name order; add
# a test by adding a file there (see README.md). Finishes with `server status` and `server down`.
set -uo pipefail

ROOT=$(git rev-parse --show-toplevel)
HERE="$ROOT/tests/acceptance/real-server"
EVALS="$ROOT/tests/acceptance/canary/evals"
MALM_BIN=${MALM_BIN:-malm}
ORIGIN=${REAL_SERVER_ORIGIN:-http://127.0.0.1:3100}
PREPARATION_TIMEOUT=${REAL_SERVER_PREPARATION_TIMEOUT:-900}
ADMIN_EMAIL=real-server@example.test

WORK=$(mktemp -d)
chmod 700 "$WORK"
mkdir "$WORK/log"
export MALM_HOME="$WORK/home"
trap 'rm -rf "$WORK"' EXIT
cd "$ROOT" || exit 2

source "$ROOT/tests/acceptance/lib.sh"

# Printed when a row failed, before the server goes away. Nothing here holds a secret: the
# `server up` output (it carries the set-password link) is never printed.
diagnostics() {
  echo "== Diagnostics"
  docker ps -a --format '{{.Names}}  {{.Status}}' | head -20
  docker exec k3d-malm-server-0 kubectl get pods -A 2>&1 | tail -40
  docker exec k3d-malm-server-0 kubectl get events -A --sort-by=.lastTimestamp 2>&1 | tail -30
  for file in "$WORK"/*.err "$WORK"/log/*; do
    [ -s "$file" ] && { echo "-- $file"; tail -n 30 "$file"; }
  done
}

finish() {
  [ $FAILED -ne 0 ] && diagnostics
  M server down >/dev/null 2>&1; check "server down" 0 $?
  check "no malm containers after down" 0 "$(docker ps -a --format '{{.Names}}' | grep -c '^k3d-malm')"
  echo
  echo "== Result"
  printf '  %-34s %-10s %-34s %s\n' CHECK EXPECTED ACTUAL RESULT
  printf '%s\n' "${ROWS[@]/#/  }"
  if [ $FAILED -ne 0 ]; then echo "REAL-SERVER JOB FAILED"; exit 1; fi
  echo "REAL-SERVER JOB PASSED"
  exit 0
}

echo "== Phase 1: fresh server up without provider keys"
server_up keyless "${NOKEYS[@]}" -- || finish
check "gateway has no routes" none "$(gateway_providers)"
bootstrap_auth keyless.out && check "admin password and API key" ok ok || { check "admin password and API key" ok failed; finish; }
# A keyless server still answers setup and a dry run; the dry run's content is not asserted here.
(cd "$EVALS/claude-cli-npm" && MA eval setup --config ./eval.json >"$WORK/log/keyless-setup.json" 2>"$WORK/log/keyless-setup.err")
KEYLESS_EVAL=$(jv 'd.data.evaluation_id' <"$WORK/log/keyless-setup.json")
MA eval execute --evaluation "$KEYLESS_EVAL" --dry-run >"$WORK/log/keyless-dry-run.json" 2>"$WORK/log/keyless-dry-run.err"
check "keyless setup and dry run answer" true "$(jv 'd.data.dry_run' <"$WORK/log/keyless-dry-run.json")"

echo "== Phase 2: upgrade in place with placeholder keys"
export ANTHROPIC_API_KEY=ci-placeholder-not-a-key OPENAI_API_KEY=ci-placeholder-not-a-key DEEPSEEK_API_KEY=ci-placeholder-not-a-key
server_up keyed env -- || finish
check "gateway has all three routes" anthropic,deepseek,openai "$(gateway_providers)"

for file in "$HERE"/checks/*.sh; do
  echo "== $(basename "$file" .sh)"
  source "$file"
done

echo "== Server status"
check "api reachable" yes "$(M server status 2>/dev/null | grep -q '"reachable":true' && echo yes || echo no)"
finish
