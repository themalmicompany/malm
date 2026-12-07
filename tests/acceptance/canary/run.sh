#!/usr/bin/env bash
# Canary driver: runs the committed canary evals on a fresh local k3d server and walks the server
# and run life cycles. Needs Docker, takes 30+ minutes and spends model tokens. Never run in CI.
# Keys come from the environment by name only: ANTHROPIC_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY,
# CLAUDE_CODE_OAUTH_TOKEN (a `claude setup-token` token, for the Claude plan phase).
set -uo pipefail

ROOT=$(git rev-parse --show-toplevel)
HERE="$ROOT/tests/acceptance/canary"
MALM_BIN=${MALM_BIN:-malm}
ORIGIN=${CANARY_ORIGIN:-http://127.0.0.1:3100}
WATCH_TIMEOUT=${CANARY_WATCH_TIMEOUT:-1800}
ONLY=${CANARY_ONLY:-}
ADMIN_EMAIL=canary@example.test

WORK=$(mktemp -d)
chmod 700 "$WORK"
export MALM_HOME="$WORK/home"
trap 'rm -rf "$WORK"' EXIT
cd "$ROOT" || exit 2

declare -a ROWS=()
FAILED=0
row() { # row <name> <expected> <actual> <ok|bad|skip>
  ROWS+=("$(printf '%-34s %-10s %-34s %s' "$1" "$2" "$3" "$4")")
  [ "$4" = bad ] && FAILED=1
  printf '  %-34s %-10s %-34s %s\n' "$1" "$2" "$3" "$4"
  return 0
}
check() { # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then row "$1" "$2" "$3" ok; else row "$1" "$2" "$3" bad; fi
}
jv() { node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{try{const d=JSON.parse(s);const v=('"$1"');console.log(v===undefined?"":v)}catch{console.log("")}})'; }

# Server commands take no API key; everything else uses the minted organization key.
M() { "$MALM_BIN" "$@"; }
MA() { MALM_API_KEY=$(<"$WORK/api-key") "$MALM_BIN" --api-origin "$ORIGIN" --allow-loopback-http "$@"; }
NOKEYS=(env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u DEEPSEEK_API_KEY)

have_key() { # have_key <agent>
  case "$1" in
    claude) [ -n "${ANTHROPIC_API_KEY:-}" ] ;;
    codex) [ -n "${OPENAI_API_KEY:-}" ] ;;
    opencode) [ -n "${DEEPSEEK_API_KEY:-}" ] ;;
  esac
}
key_name() { case "$1" in claude) echo ANTHROPIC_API_KEY ;; codex) echo OPENAI_API_KEY ;; opencode) echo DEEPSEEK_API_KEY ;; esac; }

# Sorted provider list in the cluster's model gateway secret: "none" when the secret is absent or
# lists no provider, "unreadable" when kubectl or the JSON fails, so a broken read never passes.
gateway_providers() {
  local raw
  docker exec k3d-malm-server-0 kubectl get namespace malm >/dev/null 2>&1 || { echo unreadable; return; }
  if ! raw=$(docker exec k3d-malm-server-0 kubectl get secret malm-model-config -n malm \
    -o jsonpath='{.data.gateway\.json}' 2>/dev/null); then echo none; return; fi
  [ -z "$raw" ] && { echo none; return; }
  local out
  out=$(printf '%s' "$raw" | base64 -d 2>/dev/null | jv '[...new Set(d.providers.map(p=>p.provider))].sort().join(",")')
  echo "${out:-unreadable}"
}

# Set the admin password from the one-time link `up` printed, then mint an organization API key the
# way the CLI device login does (a fresh MALM_HOME has no credential store).
bootstrap_auth() { # bootstrap_auth <up-output-file>
  umask 077
  openssl rand -hex 18 >"$WORK/password"
  UP_OUT="$WORK/$1" PW_FILE="$WORK/password" KEY_FILE="$WORK/api-key" ORIGIN="$ORIGIN" EMAIL="$ADMIN_EMAIL" node --input-type=module - <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const { UP_OUT, PW_FILE, KEY_FILE, ORIGIN, EMAIL } = process.env;
const password = readFileSync(PW_FILE, 'utf8').trim();
let cookies = [];
const call = async (path, body, headers = {}) => {
  const res = await fetch(ORIGIN + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: cookies.join('; '), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  cookies = [...cookies, ...res.headers.getSetCookie().map((c) => c.split(';')[0])];
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const link = readFileSync(UP_OUT, 'utf8').match(/https?:\/\/[^\s"]+token=[^\s"]+/u)?.[0];
if (!link) throw new Error('no set-password link in the up output');
const url = new URL(link);
const token = url.searchParams.get('token') ?? new URLSearchParams(url.hash.slice(1)).get('token');
let r = await call('/api/auth/reset-password', { newPassword: password, token });
if (r.status !== 200) throw new Error(`reset-password ${r.status}`);
const start = (await call('/api/auth/device/code', { client_id: 'malm-cli' })).body;
await call('/api/auth/sign-in/email', { email: EMAIL, password });
const org = (await call('/api/auth/organization/list')).body[0].id;
r = await call('/api/auth/cli/device/approve', { userCode: start.user_code, organizationId: org });
if (r.status !== 200) throw new Error(`device approve ${r.status}`);
await new Promise((done) => setTimeout(done, ((start.interval ?? 5) + 1) * 1000));
const tok = (await call('/api/auth/cli/token', { device_code: start.device_code, client_id: 'malm-cli' })).body;
r = await call(`/v1/orgs/${org}/api-keys`, { name: 'canary' }, { authorization: `Bearer ${tok.access_token}`, 'malm-credential-type': 'oauth' });
if (r.status >= 300) throw new Error(`api-key ${r.status}`);
writeFileSync(KEY_FILE, r.body.key ?? r.body.api_key ?? r.body.secret, { mode: 0o600 });
JS
}

server_up() { # server_up <label> <env-prefix...> -- <up args...>; output kept private (set-password link)
  local label=$1; shift
  local -a prefix=()
  while [ "$1" != -- ]; do prefix+=("$1"); shift; done
  shift
  ( umask 077; "${prefix[@]}" "$MALM_BIN" server up --admin-email "$ADMIN_EMAIL" --admin-name "Canary Admin" \
      --admin-org "Canary Org" --admin-slug canary "$@" </dev/null >"$WORK/$label.out" 2>"$WORK/$label.err" )
  local rc=$?
  if [ $rc -eq 0 ]; then
    check "server up ($label)" ok ok
  else
    row "server up ($label)" ok "exit $rc: $(sed -n 's/.*"code":"\([A-Z_]*\)".*/\1/p' "$WORK/$label.out" | head -1)" bad
  fi
  return $rc
}

status_of() { # status_of <evaluation> <execution>
  MA execution watch --evaluation "$1" --execution "$2" --once 2>/dev/null | jv 'd.data.execution.status'
}

# run_eval <name> <pass|fail> [execute args...]: setup, execute, watch, grade with --check, download.
# --check exits 0 when every check passed and 2 when a check failed (3 means incomplete).
LAST_EVAL="" LAST_EXEC=""
run_eval() {
  local name=$1 want=$2 agent=${1%%-*}; shift 2
  if ! have_key "$agent" && [[ " $* " != *" --claude-plan "* ]]; then
    row "$name" "$want" "no $(key_name "$agent")" skip; return 0
  fi
  local dir="$HERE/evals/$name" e x rc
  e=$(cd "$dir" && MA eval setup --config ./eval.json 2>"$WORK/$name.err" | jv 'd.data.evaluation_id')
  x=$(MA eval execute --evaluation "$e" "$@" 2>>"$WORK/$name.err" | jv 'd.data.execution.execution_id')
  if [ -z "$e" ] || [ -z "$x" ]; then row "$name" "$want" "setup or execute failed" bad; return 0; fi
  LAST_EVAL=$e LAST_EXEC=$x
  MA execution watch --evaluation "$e" --execution "$x" --timeout "$WATCH_TIMEOUT" --interval 10 >/dev/null 2>&1
  MA execution results --evaluation "$e" --execution "$x" --check >"$WORK/$name.results" 2>&1; rc=$?
  rm -rf "$WORK/reports/$name"; mkdir -p "$WORK/reports"
  MA execution download --evaluation "$e" --execution "$x" --output "$WORK/reports/$name" >/dev/null 2>&1
  local expect_rc=0 actual
  [ "$want" = fail ] && expect_rc=2
  case $rc in 0) actual=passed ;; 2) actual="failed checks" ;; 3) actual=incomplete ;; *) actual="exit $rc" ;; esac
  if [ "$rc" = "$expect_rc" ]; then row "$name" "$want" "$actual" ok; else row "$name" "$want" "$actual" bad; fi
}

echo "== Phase 1: first up without provider keys"
server_up keyless "${NOKEYS[@]}" -- || { echo "no server, stopping"; exit 1; }
check "gateway has no routes" none "$(gateway_providers)"

echo "== Phase 2: up with keys adds routes (FOUND-390)"
keys=()
[ -n "${ANTHROPIC_API_KEY:-}" ] && keys+=(anthropic)
[ -n "${DEEPSEEK_API_KEY:-}" ] && keys+=(deepseek)
[ -n "${OPENAI_API_KEY:-}" ] && keys+=(openai)
if [ ${#keys[@]} -eq 0 ]; then echo "set at least one provider key"; exit 1; fi
server_up keyed env -- || exit 1
check "gateway routes added" "$(IFS=,; echo "${keys[*]}")" "$(gateway_providers)"
if bootstrap_auth keyless.out; then check "admin password and API key" ok ok; else check "admin password and API key" ok failed; exit 1; fi

echo "== Phase 3: every eval, one trial each"
for dir in "$HERE"/evals/*/; do
  name=$(basename "$dir")
  [ -n "$ONLY" ] && [[ " $ONLY " != *" $name "* ]] && continue
  case $name in *-fail-*) run_eval "$name" fail ;; *) run_eval "$name" pass ;; esac
done

echo "== Phase 4: run life cycle on claude-cli-npm"
if have_key claude; then
  run_eval claude-cli-npm pass
  e=$LAST_EVAL; done_x=$LAST_EXEC
  for action in grade review render; do
    MA execution "$action" --evaluation "$e" --execution "$done_x" >/dev/null 2>&1; check "$action saved execution" 0 $?
  done
  MA execution rerun --evaluation "$e" --execution "$done_x" >/dev/null 2>&1; check "rerun saved trial" 0 $?
  MA execution watch --evaluation "$e" --execution "$done_x" --timeout "$WATCH_TIMEOUT" --interval 10 >/dev/null 2>&1
  check "report downloaded" yes "$([ -f "$WORK/reports/claude-cli-npm/report.html" ] && echo yes || echo no)"
  # Two executions back to back: the second queues behind the first.
  run=$(MA eval execute --evaluation "$e" 2>/dev/null | jv 'd.data.execution.execution_id')
  queued=$(MA eval execute --evaluation "$e" 2>/dev/null | jv 'd.data.execution.execution_id')
  MA execution cancel --evaluation "$e" --execution "$queued" >/dev/null 2>&1
  sleep 5
  check "cancel while queued" cancelled "$(status_of "$e" "$queued" | sed -E 's/^cancel(l)?ed$/cancelled/')"
  reached=no
  for _ in $(seq 60); do [ "$(status_of "$e" "$run")" = running ] && { reached=yes; break; }; sleep 5; done
  check "first execution reached running" yes "$reached"
  MA execution cancel --evaluation "$e" --execution "$run" >/dev/null 2>&1
  MA execution watch --evaluation "$e" --execution "$run" --timeout 300 --interval 5 >/dev/null 2>&1
  check "cancel while running" cancelled "$(status_of "$e" "$run" | sed -E 's/^cancel(l)?ed$/cancelled/')"
else
  row "run life cycle" ok "no ANTHROPIC_API_KEY" skip
fi

echo "== Phase 5: in-place upgrade (up again)"
server_up upgrade env -- && {
  check "api reachable after upgrade" yes "$(M server status 2>/dev/null | grep -q '"reachable":true' && echo yes || echo no)"
  check "evaluations kept" yes "$(MA eval list 2>/dev/null | grep -q '"evaluation_id"' && echo yes || echo no)"
  check "gateway routes kept" "$(IFS=,; echo "${keys[*]}")" "$(gateway_providers)"
}

echo "== Phase 6: Claude plan only (down, then up --claude-plan without keys)"
if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  M server down >/dev/null 2>&1; check "server down" 0 $?
  server_up plan "${NOKEYS[@]}" -- --claude-plan && {
    bootstrap_auth plan.out || row "admin password and API key (plan)" ok failed bad
    printf '%s' "$CLAUDE_CODE_OAUTH_TOKEN" | M plan connect claude >/dev/null 2>&1; check "plan connect" 0 $?
    run_eval claude-cli-npm pass --claude-plan
  }
else
  row "claude plan only" ok "no CLAUDE_CODE_OAUTH_TOKEN" skip
fi

echo "== Phase 7: down, then up again"
M server down >/dev/null 2>&1; check "server down" 0 $?
server_up final env -- && {
  if bootstrap_auth final.out; then run_eval claude-cli-npm pass; else row "admin password and API key (final)" ok failed bad; fi
}

echo
echo "== Result"
printf '  %-34s %-10s %-34s %s\n' CHECK EXPECTED ACTUAL RESULT
printf '%s\n' "${ROWS[@]/#/  }"
if [ $FAILED -ne 0 ]; then echo "CANARY FAILED"; exit 1; fi
echo "CANARY PASSED (skipped rows were not run)"
