#!/usr/bin/env bash
# Pre-release real-server job. Needs Docker (6 GiB or more) and no secrets or model keys.
# A fresh `malm server up` with no provider key, then the same server upgraded in place with
# placeholder keys, so the controller and sealed runtime exist and preparation can run. Every provider
# route is then pointed at fake-model.ts inside the gateway pod, so no call leaves the runner, and
# every execution is cancelled once its preparation has finished. Every file in checks/ then runs in
# name order; add a test by adding a file there (see README.md). Ends with `server status` and `down`.
set -uo pipefail

ROOT=$(git rev-parse --show-toplevel)
HERE="$ROOT/tests/acceptance/real-server"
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

# The canary's downloaded jq is the arm64 build; use the amd64 build on an x86_64 runner.
EVALS="$WORK/evals"
cp -R "$ROOT/tests/acceptance/canary/evals" "$EVALS"
if [ "$(uname -m)" = x86_64 ]; then
  node -e '
const fs = require("fs"), file = process.argv[1], config = JSON.parse(fs.readFileSync(file, "utf8"));
config.source = { kind: "download", url: "https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-linux-amd64",
  sha256: "5942c9b0934e510ee61eb3e30273f1b3fe2590df93933a93d7c58b81d19c8ff5" };
fs.writeFileSync(file, JSON.stringify(config, null, 2));' "$EVALS/claude-cli-download/eval.json"
fi

# Point every provider route at fake-model.ts, run as a sidecar of the gateway pod. The gateway
# accepts plain HTTP only on loopback (validateModelDestinations), so the fake shares its pod.
FAKE_MODEL_PORT=18080
use_fake_model() {
  local k=(docker exec -i k3d-malm-server-0 kubectl -n malm) deployment
  "${k[@]}" get secret malm-model-config -o json | node -e '
let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
  const secret = JSON.parse(s), config = JSON.parse(Buffer.from(secret.data["gateway.json"], "base64"));
  for (const route of config.providers) route.providerUrl = `http://127.0.0.1:${process.argv[1]}${new URL(route.providerUrl).pathname}`;
  secret.data["gateway.json"] = Buffer.from(JSON.stringify(config)).toString("base64");
  console.log(JSON.stringify(secret));
});' "$FAKE_MODEL_PORT" | "${k[@]}" replace -f - >/dev/null || return 1
  deployment=$("${k[@]}" get deployment -l app.kubernetes.io/component=model-gateway -o name) || return 1
  # Adding the container restarts the pod, whose init container copies the patched config.
  "${k[@]}" get "$deployment" -o json | node -e '
let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
  const gateway = JSON.parse(s).spec.template.spec.containers[0];
  console.log(JSON.stringify([{ op: "add", path: "/spec/template/spec/containers/-", value: {
    name: "fake-model", image: gateway.image, imagePullPolicy: gateway.imagePullPolicy,
    securityContext: gateway.securityContext,
    resources: { requests: { cpu: "10m", memory: "64Mi" }, limits: { memory: "128Mi" } },
    env: [{ name: "FAKE_MODEL_PORT", value: process.argv[1] }],
    command: ["node", "--input-type=module-typescript", "-e", process.argv[2]] } }]));
});' "$FAKE_MODEL_PORT" "$(<"$HERE/fake-model.ts")" >"$WORK/fake-model-patch.json" || return 1
  "${k[@]}" patch "$deployment" --type=json -p "$(<"$WORK/fake-model-patch.json")" >/dev/null &&
    "${k[@]}" rollout status "$deployment" --timeout=300s >/dev/null
}

# Each provider route's origin, sorted and deduplicated.
gateway_origins() {
  docker exec k3d-malm-server-0 kubectl get secret malm-model-config -n malm -o jsonpath='{.data.gateway\.json}' |
    base64 -d | jv '[...new Set(d.providers.map((p) => new URL(p.providerUrl).origin))].sort().join(",")'
}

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
  echo "== Fake model calls"
  docker exec k3d-malm-server-0 kubectl -n malm logs -l app.kubernetes.io/component=model-gateway -c fake-model --tail=-1 2>/dev/null |
    sort | uniq -c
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
use_fake_model && check "gateway restarted with the fake model" ok ok || { check "gateway restarted with the fake model" ok failed; finish; }
check "every route calls the fake model" "http://127.0.0.1:$FAKE_MODEL_PORT" "$(gateway_origins)"

for file in "$HERE"/checks/*.sh; do
  echo "== $(basename "$file" .sh)"
  source "$file"
done

echo "== Server status"
check "api reachable" yes "$(M server status 2>/dev/null | grep -q '"reachable":true' && echo yes || echo no)"
finish
