#!/usr/bin/env bash
# Live checks for FOUND-458, 459, 465, 452 and 464 on a real Linux kernel (a GitHub-hosted
# ubuntu-24.04 runner). Run by .github/workflows/linux-live-checks.yml, never locally: it runs
# `malm server up`, rewrites the kernel's AppArmor profiles and restarts Docker.
#
# It needs no secret and spends nothing. Preparation only runs after `eval execute` is admitted,
# and admission wants a model route on the server and an agent key. ANTHROPIC_API_KEY below is a
# fixed placeholder, never a credential: the preparation build never calls a model, and the trial
# that follows fails at its first model call. Nothing here checks a model-backed outcome.
#
# Results go to $OUT/results.txt and the job summary as PASS, FAIL or NOT RUN, with the observed
# line. OBSERVED rows record behavior the tickets ask to see and do not fail the job.
set -uo pipefail

ROOT=$(git rev-parse --show-toplevel)
OUT=${LIVE_CHECKS_OUT:-$ROOT/live-checks-out}
MALM=${MALM_BIN:-malm}
ORIGIN=http://127.0.0.1:3100
EMAIL=live-checks@example.test
NODE=k3d-malm-server-0
PROFILES=$ROOT/infra/kubernetes/trials
TRIAL=malm-kubernetes-trial-v1 RUNTIME=cri-containerd.apparmor.d BUILDER=malm-buildkit-userns-v1
export ANTHROPIC_API_KEY=sk-ant-placeholder-not-a-real-key

WORK=$(mktemp -d)
chmod 700 "$WORK"
export MALM_HOME="$WORK/home"
mkdir -p "$OUT"
: >"$OUT/results.txt"
FAILED=0
# A crash exits non-zero, and so does any FAIL or a 458 NOT RUN (the check this job exists to show).
trap 'rc=$?; "$MALM" server down >/dev/null 2>&1 || true; rm -rf "$WORK"; [ "$FAILED" = 0 ] || rc=1; exit $rc' EXIT

res() { # res <ticket> <PASS|FAIL|NOT RUN|OBSERVED> <one line>
  printf '%-14s %-9s %s\n' "$1" "$2" "$3" | tee -a "$OUT/results.txt"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || printf '| %s | %s | %s |\n' "$1" "$2" "${3//|/\\|}" >>"$GITHUB_STEP_SUMMARY"
  [ "$2" != FAIL ] && ! { [ "$1" = 458 ] && [ "$2" = 'NOT RUN' ]; } || FAILED=1
}
[ -z "${GITHUB_STEP_SUMMARY:-}" ] || printf '| Check | Result | Observed |\n| --- | --- | --- |\n' >>"$GITHUB_STEP_SUMMARY"

# Read the file once: `cat | grep -q` can die of SIGPIPE under pipefail and report a loaded profile as missing.
loaded() { local p; p=$(sudo cat /sys/kernel/security/apparmor/profiles) && grep -q "^$1 " <<<"$p"; }
all_loaded() { loaded "$TRIAL" && loaded "$RUNTIME" && loaded "$BUILDER"; }
K() { docker exec "$NODE" kubectl --request-timeout=20s "$@"; }
MA() { MALM_API_KEY=$(<"$WORK/api-key") "$MALM" --json --api-origin "$ORIGIN" --allow-loopback-http "$@"; }
first() { head -n 1 | cut -c1-300; }
redact() { sed -E 's/((token|key|secret|password)[=:" ]+)[^ "&,]+/\1<redacted>/Ig'; }

# `up` prints a one-time set-password link, so its output stays in $WORK; only AppArmor lines are kept.
up() { # up <label>
  "$MALM" server up --admin-email "$EMAIL" --admin-name 'Live Checks' --admin-org 'Live Checks Org' \
    --admin-slug live-checks </dev/null >"$WORK/$1.out" 2>"$WORK/$1.err"
  local rc=$?
  cat "$WORK/$1.out" "$WORK/$1.err" | grep -i apparmor | redact >"$OUT/$1.apparmor.txt"
  tail -n 8 "$WORK/$1.err" | redact >"$OUT/$1.stderr-tail.txt"
  return $rc
}

# Set the admin password from the link `up` printed, then mint an API key the way the CLI's device
# login does (the same steps as tests/acceptance/canary/run.sh).
bootstrap_auth() {
  openssl rand -hex 18 >"$WORK/password"
  UP_OUT="$WORK/up-1.out" PW_FILE="$WORK/password" KEY_FILE="$WORK/api-key" ORIGIN="$ORIGIN" EMAIL="$EMAIL" node --input-type=module - <<'JS'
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
r = await call(`/v1/orgs/${org}/api-keys`, { name: 'live-checks' }, { authorization: `Bearer ${tok.access_token}`, 'malm-credential-type': 'oauth' });
if (r.status >= 300) throw new Error(`api-key ${r.status}`);
writeFileSync(KEY_FILE, r.body.key ?? r.body.api_key ?? r.body.secret, { mode: 0o600 });
JS
}

# Kubelet's own words: pods that carry a status reason and AppArmor events, from the node.
kdump() { # kdump <run>
  K get pods -A -o json | jq -r '.items[] | select(.status.reason != null) |
    "\(.metadata.name) phase=\(.status.phase) reason=\(.status.reason) \(.status.message // "")"' >"$OUT/$1.reasons.txt" 2>&1
  K get events -A -o json | jq -r '.items[] | select(.reason == "AppArmor" or ((.message // "") | test("apparmor"; "i"))) |
    "\(.involvedObject.name) \(.reason): \(.message)"' >>"$OUT/$1.reasons.txt" 2>&1
  { K get pods -A -o wide; K get events -A --sort-by=.lastTimestamp
    for p in $(K -n malm get pods -o name); do echo "== $p"; K -n malm logs "$p" --all-containers --tail=200; done
  } 2>&1 | redact >"$OUT/$1.cluster.txt"
}

# Execute the prepared eval and wait for the outcome. RUN=ran when an execution was admitted.
run_eval() { # run_eval <run>
  local f=$OUT/$1.txt out id
  out=$(MA eval execute --evaluation "$EVAL" 2>>"$f"); printf '%s\n' "$out" >>"$f"
  id=$(jq -r '.data.execution.execution_id // empty' <<<"$out" 2>/dev/null)
  if [ -z "$id" ]; then RUN=rejected; return; fi
  MA execution watch --evaluation "$EVAL" --execution "$id" --interval 10 --timeout 600 >>"$f" 2>&1
  MA execution results --evaluation "$EVAL" --execution "$id" >>"$f" 2>&1
  kdump "$1" # before cancel, while the pods and their statuses still exist
  MA execution cancel --evaluation "$EVAL" --execution "$id" >/dev/null 2>&1
  RUN=ran
}
# The error a user sees: the first output lines that carry a code or an AppArmor message.
user_sees() { grep -E 'PREPARATION_[A-Z_]+|TRIAL_APPARMOR_PROFILE_NOT_LOADED|[Aa]pp[Aa]rmor' "$OUT/$1.txt" | first; }
clean_run() { [ "$RUN" = ran ] && ! grep -qE 'PREPARATION_[A-Z_]+|TRIAL_APPARMOR_PROFILE_NOT_LOADED' "$OUT/$1.txt" && ! grep -qE 'reason=AppArmor| AppArmor: ' "$OUT/$1.reasons.txt"; }

# ---------------------------------------------------------------------------
# 458: sysctl, first up, second up
# ---------------------------------------------------------------------------
restriction=$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>&1)
echo "kernel.apparmor_restrict_unprivileged_userns = $restriction" | tee "$OUT/sysctl.txt"
uname -r | tee -a "$OUT/sysctl.txt"
sudo cat /sys/kernel/security/apparmor/profiles | grep -E "^($TRIAL|$RUNTIME|$BUILDER) " >"$OUT/profiles-before.txt" || true
already=$(wc -l <"$OUT/profiles-before.txt")

if [ "$restriction" != 1 ]; then
  res 458 'NOT RUN' "sysctl is '$restriction', not 1, so the check does not apply"
  exit 0
fi
cd "$ROOT" || exit 1
if [ "$already" != 0 ]; then
  res 458 'NOT RUN' "$already of the 3 profiles were already loaded before up, so loading is not proved"
  exit 0
fi
if ! up up-1; then
  res 458 FAIL "first up failed: $(first <"$OUT/up-1.stderr-tail.txt")"
  for t in 459 465 452 464; do res "$t" 'NOT RUN' 'first up failed'; done
  exit 0
fi
sudo cat /sys/kernel/security/apparmor/profiles | grep -E "^($TRIAL|$RUNTIME|$BUILDER) " | sort >"$OUT/profiles-after-up-1.txt"
if ! all_loaded; then
  res 458 FAIL "up exited 0 but these profiles are missing: $(grep -cE "^($TRIAL|$RUNTIME|$BUILDER) " "$OUT/profiles-after-up-1.txt") of 3 listed"
else
  up up-2; rc=$?
  sudo cat /sys/kernel/security/apparmor/profiles | grep -E "^($TRIAL|$RUNTIME|$BUILDER) " | sort >"$OUT/profiles-after-up-2.txt"
  if [ $rc = 0 ] && diff -q "$OUT/profiles-after-up-1.txt" "$OUT/profiles-after-up-2.txt" >/dev/null && ! grep -q 'Trials run without AppArmor' "$OUT/up-2.apparmor.txt" "$OUT/up-1.apparmor.txt"; then
    res 458 PASS "restriction=1; first up loaded all 3 profiles with no manual step and no without-AppArmor warning; second up exited 0 with the profile list unchanged"
  else
    res 458 FAIL "second up exit $rc; $(first <"$OUT/up-2.stderr-tail.txt")"
  fi
fi

if ! bootstrap_auth 2>"$OUT/auth.err"; then
  for t in 459 465 452; do res "$t" 'NOT RUN' "could not sign in to the local server: $(first <"$OUT/auth.err")"; done
  EVAL=''
else
  mkdir -p "$WORK/eval"
  jq 'del(.evaluation_id)' "$ROOT/fixtures/local-eval-run/semver-pass/eval.json" >"$WORK/eval/eval.json"
  EVAL=$(cd "$WORK/eval" && MA eval setup --config ./eval.json 2>"$OUT/setup.err" | jq -r '.data.evaluation_id // empty')
  [ -n "$EVAL" ] || for t in 459 465 452; do res "$t" 'NOT RUN' "eval setup failed: $(first <"$OUT/setup.err")"; done
fi

if [ -n "${EVAL:-}" ]; then
  # -------------------------------------------------------------------------
  # 459 and 465: preparation with restriction=1, three times in this job
  # -------------------------------------------------------------------------
  pass=0
  for n in 1 2 3; do
    run_eval "prep-$n"
    if [ "$RUN" = rejected ]; then
      res 459 'NOT RUN' "execute was not admitted: $(grep -E '"(code|message)"' "$OUT/prep-$n.txt" | first)"
      res 465 'NOT RUN' 'execute was not admitted, so no preparation ran'
      break
    elif clean_run "prep-$n"; then
      pass=$((pass + 1))
    else
      res 459 FAIL "run $n: $(user_sees "prep-$n"); kubelet: $(first <"$OUT/prep-$n.reasons.txt")"
      res 465 FAIL "run $n of 3 failed"
      break
    fi
  done
  if [ "$pass" = 3 ]; then
    res 459 PASS 'preparation ran with restriction=1 and no sysctl change; no PREPARATION_* code, no AppArmor rejection'
    res 465 PASS '3 consecutive preparations in one job, none failed'
  fi

  # -------------------------------------------------------------------------
  # 452: unload the trial profile, observe, then the builder profile, then heal with up
  # -------------------------------------------------------------------------
  sudo apparmor_parser -R "$PROFILES/$TRIAL" 2>"$OUT/unload.err"
  if loaded "$TRIAL"; then
    res 452 'NOT RUN' "the trial profile stayed loaded after apparmor_parser -R: $(first <"$OUT/unload.err")"
  else
    run_eval unloaded-trial
    seen=$(user_sees unloaded-trial)
    res 452-kubelet OBSERVED "trial profile unloaded: kubelet says: $(grep -m1 -i apparmor "$OUT/unloaded-trial.reasons.txt" | cut -c1-300 || true)"
    if grep -q TRIAL_APPARMOR_PROFILE_NOT_LOADED "$OUT/unloaded-trial.txt" && grep -qi 'malm server up' "$OUT/unloaded-trial.txt"; then
      res 452-error PASS "user sees: $seen"
    else
      res 452-error FAIL "no early AppArmor code with a 'malm server up' hint. run=$RUN; user sees: ${seen:-nothing matching}"
    fi
    sudo apparmor_parser -R "$PROFILES/$BUILDER" 2>>"$OUT/unload.err"
    run_eval unloaded-builder
    res 452-builder OBSERVED "builder profile unloaded: run=$RUN; kubelet: $(grep -m1 -i apparmor "$OUT/unloaded-builder.reasons.txt" | cut -c1-200 || true); user sees: $(user_sees unloaded-builder)"
    if up up-3 && all_loaded; then
      run_eval healed
      if clean_run healed; then
        res 452 PASS 'malm server up reloaded all 3 profiles and the next run had no PREPARATION_* code and no AppArmor rejection'
      else
        res 452 FAIL "up reloaded the profiles but the next run failed: $(user_sees healed)"
      fi
    else
      res 452 FAIL "up did not heal: exit/profiles: $(first <"$OUT/up-3.stderr-tail.txt")"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# 464: Docker with the containerd image store
# ---------------------------------------------------------------------------
"$MALM" server down >"$OUT/down.txt" 2>&1
echo '{"features":{"containerd-snapshotter":true}}' | sudo tee /etc/docker/daemon.json >/dev/null
sudo systemctl restart docker
if ! docker info -f '{{.DriverStatus}}' | tee "$OUT/driver-status.txt" | grep -q 'io.containerd.snapshotter.v1'; then
  res 464 'NOT RUN' "the containerd image store did not turn on: $(first <"$OUT/driver-status.txt")"
elif up up-4; then
  nodes=$(docker ps --format '{{.Names}}' | grep -E '^k3d-malm-(server|agent)-[0-9]+$' || true)
  bare=''
  for n in $nodes; do
    docker exec "$n" crictl images 2>&1 | grep -i malm | sed "s/^/$n /" >>"$OUT/crictl-images.txt" || bare="$bare $n"
  done
  if [ -n "$nodes" ] && [ -z "$bare" ]; then
    res 464 PASS "up exited 0 with the containerd store on; every node ($(echo "$nodes" | wc -w)) lists a malm image in crictl"
  else
    res 464 FAIL "up exited 0 but no malm image is listed on:${bare:- any node (none found)}"
  fi
else
  res 464 FAIL "up on the containerd store: $(grep -m1 -oE 'IMAGE_[A-Z_]+' "$WORK/up-4.err" "$WORK/up-4.out" || first <"$OUT/up-4.stderr-tail.txt")"
fi
