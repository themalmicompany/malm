#!/usr/bin/env bash
# Linux clean-clone acceptance for the self-host server path.
#
# It reproduces what a stranger does from a fresh clone and a fresh HOME:
#   1. clone the tested revision into scratch space,
#   2. install the CLI with the documented Docker-only bootstrap,
#   3. `malm server up` on k3d,
#   4. run one real synthetic evaluation and read its verified report,
#   5. `malm server down`, then assert Docker, CLI state and sign-in are clean.
#
# A stage that needs a capability the repository does not document yet stops
# with a stable `PREREQUISITE_*` code and exit status 2. This script never
# substitutes a fake server, a unit test or a dry run for the real path, and it
# never treats a blocked run as acceptance.
#
# Exit status: 0 acceptance passed, 2 blocked on a named prerequisite,
# 1 a real stage failed.
#
# Timeouts: every external command is capped; the CI job caps the whole run.
#
# Environment:
#   MALM_ACCEPTANCE_SOURCE     Checkout to clone (default: this repository).
#   MALM_ACCEPTANCE_SHA        Revision to test (default: source HEAD).
#   MALM_ACCEPTANCE_ROOT       Scratch root (default: $RUNNER_TEMP/malm-acceptance).
#   MALM_ACCEPTANCE_PRIVATE_DBUS Set by the runner inside dbus-run-session.
#   ANTHROPIC_API_KEY          Acceptance-only provider key for the semver-pass
#                              fixture. Never a production credential.
#
# The script runs a fixed, checked-in Docker-only bootstrap script (never a
# dispatch-supplied shell command) from the reviewed checkout, keeps Docker
# state, HOME, MALM_HOME and TMPDIR inside MALM_ACCEPTANCE_ROOT, redacts
# credentials from every log line, and writes timings to
# $MALM_ACCEPTANCE_ROOT/artifacts/timings.jsonl.

# Backticks in the messages below are Markdown for operators, not commands.
# shellcheck disable=SC2016

set -Eeuo pipefail
umask 077
unset MALM_API_KEY
CHECK_NAME='Linux clean-clone acceptance'
if [[ "${MALM_ACCEPTANCE_BOOTSTRAP_ONLY:-0}" == 1 ]]; then
  CHECK_NAME='Linux Docker-only bootstrap'
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${MALM_ACCEPTANCE_ROOT:-${RUNNER_TEMP:-/tmp}/malm-acceptance}"
ARTIFACTS="$ROOT/artifacts"
LOG="$ARTIFACTS/acceptance.log"
TIMINGS="$ARTIFACTS/timings.jsonl"
TOOLBIN="$ROOT/toolbin"
SOURCE_REPO="${MALM_ACCEPTANCE_SOURCE:-}"
TARGET_SHA="unknown"
PORT=3199
API_ORIGIN="http://127.0.0.1:$PORT"
# The single fixed, checked-in Docker-only bootstrap this job will run. It is
# never supplied as a dispatch input: the job blocks while this path is missing.
# This is FOUND-226's portable bootstrap: a self-contained bash script that
# downloads a pinned Node, builds the packed CLI inside the pinned Docker image,
# and installs an isolated `malm` launcher under MALM_PORTABLE_ROOT.
BOOTSTRAP_SCRIPT_REL='apps/cli/tooling/bootstrap-portable.sh'
ADMIN_EMAIL='acceptance@malm.invalid'
ADMIN_NAME='Malm acceptance'
ADMIN_ORG='Malm acceptance'

BOOTSTRAP_TIMEOUT=900
CLONE_TIMEOUT=600
UP_TIMEOUT=1800
SETUP_TIMEOUT=300
EXECUTE_TIMEOUT=300
WATCH_TIMEOUT=1200
RESULTS_TIMEOUT=300
DOWN_TIMEOUT=600
AUTH_TIMEOUT=120

STAGE_ROWS=()
SERVER_STARTED=0
SERVER_STOPPED=0
SCRIPT_STARTED=0

log() {
  printf '[acceptance %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"
}

# Replace any known credential value and the common credential shapes. Callers
# write only redacted output; raw command output never reaches a log or artifact.
redact() {
  local line name value
  while IFS= read -r line; do
    for name in ANTHROPIC_API_KEY OPENAI_API_KEY DEEPSEEK_API_KEY; do
      value="${!name:-}"
      if [[ -n "$value" ]]; then
        line="${line//"$value"/<redacted>}"
      fi
    done
    line="$(printf '%s\n' "$line" | sed -E \
      -e 's#(token=)[^&[:space:]"'"'"']+#\1<redacted>#g' \
      -e 's#(Bearer )[A-Za-z0-9._~+/=-]+#\1<redacted>#g' \
      -e 's#(sk-[A-Za-z0-9_-]{8,})#<redacted>#g')"
    printf '%s\n' "$line"
  done
}

epoch_ms() {
  local value
  value="$(date +%s%3N 2>/dev/null || true)"
  if [[ "$value" =~ ^[0-9]+$ ]]; then
    printf '%s' "$value"
  else
    printf '%s000' "$(date +%s)"
  fi
}

record() {
  local stage="$1" status="$2" code="$3" started="$4"
  local ended duration
  ended="$(epoch_ms)"
  duration=$((ended - started))
  STAGE_ROWS+=("$stage|$status|$code|$duration")
  printf '{"stage":"%s","status":"%s","code":"%s","started_epoch_ms":%s,"ended_epoch_ms":%s,"duration_ms":%s}\n' \
    "$stage" "$status" "$code" "$started" "$ended" "$duration" >>"$TIMINGS"
  log "stage $stage: $status${code:+ ($code)} in ${duration}ms"
}

# Stream a command through redaction into the log and return its status.
run_streamed() {
  local timeout_seconds="$1"
  shift
  local status=0
  set +e
  (timeout --signal=TERM --kill-after=30 "$timeout_seconds" "$@" 2>&1) | redact | tee -a "$LOG"
  status=${PIPESTATUS[0]}
  set -e
  return "$status"
}

# Capture only stdout for JSON parsing and redact both streams for the log.
run_capture() {
  local timeout_seconds="$1" outvar="$2"
  shift 2
  local output status=0 stderr_file
  stderr_file="$(mktemp "$TMPDIR/malm-capture.XXXXXX")" || return
  output="$(timeout --signal=TERM --kill-after=30 "$timeout_seconds" "$@" 2>"$stderr_file")" || status=$?
  redact <"$stderr_file" >>"$LOG"
  rm -f -- "$stderr_file"
  printf '%s\n' "$output" | redact >>"$LOG"
  printf -v "$outvar" '%s' "$output"
  return "$status"
}

json_field() {
  local document="$1" field="$2"
  printf '%s' "$document" | python3 -c '
import json, sys
path = sys.argv[1].split(".")
try:
    value = json.load(sys.stdin)
except json.JSONDecodeError:
    sys.exit(3)
for part in path:
    if not isinstance(value, dict) or part not in value:
        sys.exit(4)
    value = value[part]
if value is None:
    print("")
elif isinstance(value, bool):
    print("true" if value else "false")
else:
    print(value)
' "$field"
}

step_summary() {
  [[ -n "${GITHUB_STEP_SUMMARY:-}" ]] || return 0
  {
    printf '### %s: %s\n\n' "$CHECK_NAME" "$1"
    printf '| Stage | Result | Code | ms |\n| --- | --- | --- | --- |\n'
    local row stage status code duration
    if [[ "${#STAGE_ROWS[@]}" -gt 0 ]]; then
      for row in "${STAGE_ROWS[@]}"; do
        IFS='|' read -r stage status code duration <<<"$row"
        printf '| %s | %s | %s | %s |\n' "$stage" "$status" "${code:-—}" "$duration"
      done
    fi
  } >>"$GITHUB_STEP_SUMMARY"
}

finish() {
  local status="$1" result finished total
  trap - EXIT
  case "$status" in
    0) result=passed ;;
    2) result=blocked ;;
    *) result=failed ;;
  esac
  finished="$(epoch_ms)"
  if [[ "$SCRIPT_STARTED" -gt 0 ]]; then
    total=$((finished - SCRIPT_STARTED))
  else
    total=0
  fi
  printf '{"result":"%s","exit_status":%s,"sha":"%s","finished_epoch_ms":%s,"total_duration_ms":%s}\n' \
    "$result" "$status" "$TARGET_SHA" "$finished" "$total" >>"$ARTIFACTS/summary.jsonl"
  step_summary "$result"
  exit "$status"
}

block() {
  local code="$1" message="$2"
  log "BLOCKED $code: $message"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '**Blocked: `%s`** %s\n\n' "$code" "$message" >>"$GITHUB_STEP_SUMMARY"
  fi
  exit 2
}

fail() {
  local code="$1" message="$2"
  log "FAILED $code: $message"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '**Failed: `%s`** %s\n\n' "$code" "$message" >>"$GITHUB_STEP_SUMMARY"
  fi
  exit 1
}

# shellcheck disable=SC2329 # Invoked by the EXIT trap.
on_exit() {
  local status="$1"
  trap - EXIT
  if [[ "$SERVER_STARTED" -eq 1 && "$SERVER_STOPPED" -eq 0 ]]; then
    local started
    started="$(epoch_ms)"
    log 'recovering leftover local server before exit'
    if run_streamed "$DOWN_TIMEOUT" malm server down; then
      SERVER_STOPPED=1
      record down recovered '' "$started"
    else
      record down failed CLEANUP_FAILED "$started"
      [[ "$status" -eq 0 ]] && status=1
    fi
  fi
  finish "$status"
}

trap 'on_exit $?' EXIT

# ---------------------------------------------------------------------------
# Preflight
# ---------------------------------------------------------------------------
mkdir -p "$ROOT" "$ARTIFACTS"
: >"$LOG"
: >"$TIMINGS"
: >"$ARTIFACTS/summary.jsonl"
SCRIPT_STARTED="$(epoch_ms)"
if [[ -z "$SOURCE_REPO" ]]; then
  SOURCE_REPO="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"
fi
TARGET_SHA="${MALM_ACCEPTANCE_SHA:-$(git -C "$SOURCE_REPO" rev-parse HEAD)}"
log "acceptance root $ROOT; source $SOURCE_REPO; target $TARGET_SHA"

started="$(epoch_ms)"
if [[ "$(uname -s)" != Linux ]]; then
  record preflight blocked PREREQUISITE_PLATFORM "$started"
  block PREREQUISITE_PLATFORM 'This acceptance job runs on Linux only.'
fi

for tool in docker git python3 timeout; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    record preflight blocked PREREQUISITE_PLATFORM "$started"
    block PREREQUISITE_PLATFORM "The harness needs '$tool' on PATH."
  fi
done

# This job never touches a shared environment. Refuse a non-loopback ambient
# origin and always drop the variable: every authenticated/eval call below
# passes the explicit local origin instead.
if [[ -n "${MALM_API_ORIGIN:-}" ]] && [[ ! "${MALM_API_ORIGIN}" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?/?$ ]]; then
  record preflight blocked PREREQUISITE_PLATFORM "$started"
  block PREREQUISITE_PLATFORM 'MALM_API_ORIGIN is set to a non-loopback origin; this job must never touch a shared environment.'
fi
unset MALM_API_ORIGIN

# Before any Docker operation: refuse an overridden or remote Docker context
# and scrub ambient Docker TLS and Kubernetes context settings. The harness
# only ever talks to the local daemon on its Unix socket.
for name in DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_TLS \
  KUBECONFIG KUBERNETES_MASTER KUBERNETES_SERVICE_HOST KUBERNETES_SERVICE_PORT; do
  if [[ -n "${!name:-}" ]]; then
    record preflight blocked PREREQUISITE_DIRTY_HOST "$started"
    block PREREQUISITE_DIRTY_HOST "Ambient '$name' is set; this job must run against a clean local Docker daemon."
  fi
  unset "$name" || true
done
if [[ -n "${DOCKER_HOST:-}" && "$DOCKER_HOST" != unix:///var/run/docker.sock && "$DOCKER_HOST" != /var/run/docker.sock ]]; then
  record preflight blocked PREREQUISITE_DIRTY_HOST "$started"
  block PREREQUISITE_DIRTY_HOST 'DOCKER_HOST points away from the local Unix socket; this job never uses a remote daemon.'
fi
export DOCKER_HOST='unix:///var/run/docker.sock'

if ! docker info --format '{{.ServerVersion}}' 2>&1 | redact >>"$LOG"; then
  record preflight blocked PREREQUISITE_PLATFORM "$started"
  block PREREQUISITE_PLATFORM 'The Docker daemon is not reachable.'
fi
docker_memory="$(docker info --format '{{.MemTotal}}' 2>/dev/null || true)"
if [[ ! "$docker_memory" =~ ^[0-9]+$ ]] || [[ "$docker_memory" -lt $((6 * 1024 * 1024 * 1024)) ]]; then
  record preflight blocked PREREQUISITE_PLATFORM "$started"
  block PREREQUISITE_PLATFORM "Docker reports less than the required 6 GiB of memory (${docker_memory:-unknown} bytes)."
fi
if docker ps -a --format '{{.Names}}' | grep -q '^k3d-malm'; then
  record preflight blocked PREREQUISITE_DIRTY_HOST "$started"
  block PREREQUISITE_DIRTY_HOST 'A k3d-malm container already exists; run malm server down and retry on a clean Docker host.'
fi
record preflight ok '' "$started"

shopt -s nullglob dotglob
root_entries=("$ROOT"/*)
shopt -u nullglob dotglob
for entry in "${root_entries[@]}"; do
  if [[ "$(basename "$entry")" != artifacts ]]; then
    block PREREQUISITE_DIRTY_HOST "Scratch root $ROOT is not empty; remove it for a fresh clone and HOME."
  fi
done

# A fresh HOME so bootstrap, CLI state and credentials start from nothing. The
# clone, evaluation inputs and TMPDIR stay inside HOME so a containerized CLI
# bootstrap that mounts HOME sees them at the same paths.
export HOME="$ROOT/home"
export MALM_HOME="$HOME/.malm"
export TMPDIR="$HOME/tmp"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_CACHE_HOME="$HOME/.cache"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_STATE_HOME="$HOME/.local/state"
export DOCKER_CONFIG="$HOME/.docker"
CLONE="$HOME/src/malm"
EVAL_DIR="$HOME/work/eval"
MALM_PORTABLE_ROOT="$HOME/.malm-portable"
mkdir -p "$HOME" "$TMPDIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$DOCKER_CONFIG" "$HOME/src" "$EVAL_DIR"
log "fresh HOME $HOME; MALM_HOME $MALM_HOME"

# ---------------------------------------------------------------------------
# Fresh clone
# ---------------------------------------------------------------------------
started="$(epoch_ms)"
log "cloning $SOURCE_REPO at $TARGET_SHA"
if ! run_streamed "$CLONE_TIMEOUT" git -c advice.detachedHead=false clone --quiet --no-hardlinks "$SOURCE_REPO" "$CLONE"; then
  record clone failed CLONE_FAILED "$started"
  fail CLONE_FAILED 'The fresh clone failed.'
fi
if ! run_streamed "$CLONE_TIMEOUT" git -C "$CLONE" checkout --quiet --detach "$TARGET_SHA"; then
  record clone failed CLONE_FAILED "$started"
  fail CLONE_FAILED "The clone could not check out $TARGET_SHA."
fi
cloned_sha="$(git -C "$CLONE" rev-parse HEAD)"
if [[ "$cloned_sha" != "$TARGET_SHA" ]]; then
  record clone failed CLONE_FAILED "$started"
  fail CLONE_FAILED "The clone is at $cloned_sha, expected $TARGET_SHA."
fi
if [[ -n "$(git -C "$CLONE" status --porcelain)" ]]; then
  record clone failed CLONE_FAILED "$started"
  fail CLONE_FAILED 'The fresh clone is not clean.'
fi
printf 'HEAD %s\n' "$cloned_sha" >"$ARTIFACTS/revision.txt"
record clone ok '' "$started"

# ---------------------------------------------------------------------------
# Docker-only CLI bootstrap (fixed, checked-in script)
# ---------------------------------------------------------------------------
started="$(epoch_ms)"
BOOTSTRAP_SCRIPT="$CLONE/$BOOTSTRAP_SCRIPT_REL"
if [[ ! -f "$BOOTSTRAP_SCRIPT" || ! -x "$BOOTSTRAP_SCRIPT" ]]; then
  documented="$(grep -n 'pnpm dev:cli:install' "$CLONE/README.md" | head -n 1 || true)"
  log "checked-in bootstrap $BOOTSTRAP_SCRIPT_REL is missing; documented install still needs host Node/pnpm/nvm (README.md:${documented:-not found})"
  record bootstrap blocked PREREQUISITE_BOOTSTRAP_MISSING "$started"
  block PREREQUISITE_BOOTSTRAP_MISSING \
    "The checked-in Docker-only bootstrap '$BOOTSTRAP_SCRIPT_REL' is not present in this revision (the docs still install the CLI with host Node/pnpm/nvm; FOUND-226). This job never runs a dispatch-supplied shell command."
fi
log "bootstrap script: $BOOTSTRAP_SCRIPT_REL"

# Build a PATH of symlinks to every current tool except host JavaScript
# runtimes, so the bootstrap is proven to work with only Docker and ordinary
# system tools. This keeps Docker reachable when it shares a directory with a
# host Node installation.
mkdir -p "$TOOLBIN"
IFS=':' read -r -a path_entries <<<"$PATH"
for entry in "${path_entries[@]}"; do
  [[ -d "$entry" ]] || continue
  for executable in "$entry"/*; do
    [[ -f "$executable" && -x "$executable" ]] || continue
    name="${executable##*/}"
    case "$name" in
      node | nodejs | npm | npx | pnpm | corepack | yarn | bun) continue ;;
    esac
    [[ -e "$TOOLBIN/$name" ]] || ln -s "$executable" "$TOOLBIN/$name"
  done
done

for tool in node nodejs npm pnpm npx corepack yarn bun; do
  if PATH="$TOOLBIN" command -v "$tool" >/dev/null 2>&1; then
    record bootstrap blocked PREREQUISITE_BOOTSTRAP_MISSING "$started"
    block PREREQUISITE_BOOTSTRAP_MISSING "A host '$tool' is still reachable; the Docker-only bootstrap cannot be proven."
  fi
done
if PATH="$TOOLBIN" command -v malm >/dev/null 2>&1; then
  record bootstrap blocked PREREQUISITE_DIRTY_HOST "$started"
  block PREREQUISITE_DIRTY_HOST 'A malm CLI is already on PATH before the bootstrap; run this on a clean runner so the bootstrap is what installs it.'
fi

log 'running the checked-in Docker-only bootstrap in a sanitized environment'
# The bootstrap enforces a local Docker Unix socket itself (it refuses any
# ambient DOCKER_HOST/DOCKER_CONTEXT/BUILDX_BUILDER and isolates DOCKER_CONFIG),
# so it is invoked with a clean environment and no Docker overrides. The harness
# preflight above already pinned the local socket for its own docker calls.
if ! run_streamed "$BOOTSTRAP_TIMEOUT" env -i \
  HOME="$HOME" PATH="$TOOLBIN" TMPDIR="$TMPDIR" TERM=dumb LANG=C.UTF-8 \
  MALM_PORTABLE_ROOT="$MALM_PORTABLE_ROOT" \
  bash -c 'cd "$1" || exit 1; exec bash "$2"' _ "$CLONE" "$BOOTSTRAP_SCRIPT"; then
  record bootstrap failed BOOTSTRAP_FAILED "$started"
  fail BOOTSTRAP_FAILED 'The checked-in Docker-only bootstrap failed.'
fi

# The portable bootstrap installs a `malm` launcher shim that resolves the
# verified Node relative to its own path, so it must be invoked from its real
# location (never via a symlink) to keep that resolution intact.
PORTABLE_CLI="$MALM_PORTABLE_ROOT/cli/bin"
if [[ ! -x "$PORTABLE_CLI/malm" ]]; then
  record bootstrap failed BOOTSTRAP_FAILED "$started"
  fail BOOTSTRAP_FAILED 'The bootstrap finished but did not produce the portable `malm` launcher.'
fi
export PATH="$PORTABLE_CLI:$HOME/.local/bin:$MALM_HOME/bin:$TOOLBIN"
if ! command -v malm >/dev/null 2>&1; then
  record bootstrap failed BOOTSTRAP_FAILED "$started"
  fail BOOTSTRAP_FAILED 'The bootstrap finished but `malm` is not on PATH.'
fi
if ! run_streamed "$CLONE_TIMEOUT" malm --version; then
  record bootstrap failed BOOTSTRAP_FAILED "$started"
  fail BOOTSTRAP_FAILED '`malm --version` failed after the bootstrap.'
fi
if ! run_streamed "$CLONE_TIMEOUT" malm server up --help; then
  record bootstrap failed BOOTSTRAP_FAILED "$started"
  fail BOOTSTRAP_FAILED 'The installed CLI has no `malm server` command.'
fi
record bootstrap ok '' "$started"

if [[ "${MALM_ACCEPTANCE_BOOTSTRAP_ONLY:-0}" == 1 ]]; then
  log 'Docker-only bootstrap acceptance passed.'
  exit 0
fi

# ---------------------------------------------------------------------------
# Provider key (acceptance-only fixture credential)
# ---------------------------------------------------------------------------
started="$(epoch_ms)"
fixture_source="$CLONE/fixtures/local-eval-run/semver-pass/eval.json"
if [[ -z "${ANTHROPIC_API_KEY:-}" ]]; then
  record provider blocked PREREQUISITE_PROVIDER_MISSING "$started"
  block PREREQUISITE_PROVIDER_MISSING \
    'The supported synthetic fixture (fixtures/local-eval-run/semver-pass) needs ANTHROPIC_API_KEY. Supply a dedicated acceptance-only provider credential; this job never uses a production key.'
fi
if ! grep -q 'ANTHROPIC_API_KEY' "$fixture_source"; then
  record provider failed FIXTURE_CHANGED "$started"
  fail FIXTURE_CHANGED 'The semver-pass fixture no longer uses ANTHROPIC_API_KEY; review the acceptance fixture before running.'
fi
record provider ok '' "$started"

# ---------------------------------------------------------------------------
# malm server up
# ---------------------------------------------------------------------------
capture_startup_failure() {
  local node=k3d-malm-server-0 node_id owner running
  local pod_columns='POD:.metadata.name,NODE:.spec.nodeName,PHASE:.status.phase,REASON:.status.reason'
  pod_columns+=',READY:.status.containerStatuses[*].ready,WAITING:.status.containerStatuses[*].state.waiting.reason'
  pod_columns+=',INIT_WAITING:.status.initContainerStatuses[*].state.waiting.reason,TERMINATED:.status.containerStatuses[*].state.terminated.reason'
  {
    timeout --kill-after=2 8 df -kP "$ROOT" | awk 'NR == 2 { printf "runner_disk_kib total=%s used=%s free=%s\n", $2, $3, $4 }' || true
    read -r running owner node_id <<<"$(timeout --kill-after=2 8 docker inspect \
      --format '{{.State.Running}} {{index .Config.Labels "malm.io/owner"}} {{.Id}}' "$node" 2>/dev/null)"
    if [[ "$running" == true && "$owner" == malm-cli && "$node_id" =~ ^[0-9a-f]{64}$ ]]; then
      timeout --kill-after=2 10 docker exec "$node_id" kubectl --request-timeout=8s get nodes \
        -o 'custom-columns=NODE:.metadata.name,CONDITIONS:.status.conditions[*].type,STATUSES:.status.conditions[*].status' 2>/dev/null || true
      timeout --kill-after=2 10 docker exec "$node_id" kubectl --request-timeout=8s -n malm get pods \
        -o "custom-columns=$pod_columns" 2>/dev/null || true
      timeout --kill-after=2 10 docker exec "$node_id" kubectl --request-timeout=8s -n malm get deployments,jobs \
        -o 'custom-columns=KIND:.kind,OBJECT:.metadata.name,CONDITIONS:.status.conditions[*].type,STATUSES:.status.conditions[*].status,REASONS:.status.conditions[*].reason' 2>/dev/null || true
      timeout --kill-after=2 10 docker exec "$node_id" kubectl --request-timeout=8s -n malm get events --field-selector type=Warning \
        -o 'custom-columns=OBJECT:.involvedObject.name,REASON:.reason,COUNT:.count' 2>/dev/null || true
    fi
  } | redact >"$ARTIFACTS/startup-failure.log"
}

started="$(epoch_ms)"
if [[ "${MALM_ACCEPTANCE_PRIVATE_DBUS:-0}" != 1 || -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]] || ! command -v gnome-keyring-daemon >/dev/null; then
  record up blocked PREREQUISITE_KEYRING_MISSING "$started"
  block PREREQUISITE_KEYRING_MISSING 'Full acceptance requires a fresh D-Bus session and Linux Secret Service.'
fi
unset GNOME_KEYRING_CONTROL SSH_AUTH_SOCK
export XDG_RUNTIME_DIR="$HOME/.xdg-runtime"
mkdir -m 700 -- "$XDG_RUNTIME_DIR"
if ! python3 -c 'import secrets; print(secrets.token_urlsafe(32), end="")' |
  gnome-keyring-daemon --daemonize --components=secrets --unlock >/dev/null ||
  ! gdbus wait --session --timeout=15 org.freedesktop.secrets; then
  record up blocked PREREQUISITE_KEYRING_MISSING "$started"
  block PREREQUISITE_KEYRING_MISSING 'The isolated credential store could not be unlocked.'
fi
log "starting the local server on port $PORT"
SERVER_STARTED=1
if ! up_json="$(timeout --signal=TERM --kill-after=30 "$UP_TIMEOUT" malm --json server up \
  --source "$CLONE" --port "$PORT" \
  --admin-email "$ADMIN_EMAIL" --admin-name "$ADMIN_NAME" --admin-org "$ADMIN_ORG" \
  2> >(redact | tee -a "$LOG" >&2))"; then
  printf '%s\n' "$up_json" | redact >>"$LOG"
  record up failed SERVER_UP_FAILED "$started"
  capture_startup_failure || true
  fail SERVER_UP_FAILED '`malm server up` failed.'
fi
printf '%s\n' "$up_json" | redact >>"$LOG"
reset_url="$(json_field "$up_json" data.admin.set_password_url)" ||
  fail AUTH_BOOTSTRAP_FAILED 'The new local admin has no set-password link.'
unset up_json

status_json=''
if ! run_capture "$AUTH_TIMEOUT" status_json malm --json server status; then
  record up failed SERVER_UP_FAILED "$started"
  fail SERVER_UP_FAILED '`malm server status` failed after `up`.'
fi
printf '%s\n' "$status_json" | redact >"$ARTIFACTS/server-status.json"
if [[ "$(json_field "$status_json" data.state.exists)" != 'true' ]]; then
  record up failed SERVER_UP_FAILED "$started"
  fail SERVER_UP_FAILED 'The server record is missing after `up`.'
fi
if [[ "$(json_field "$status_json" data.api.reachable)" != 'true' ]]; then
  record up failed SERVER_UP_FAILED "$started"
  fail SERVER_UP_FAILED 'The local API is not reachable after `up`.'
fi
if ! printf '%s' "$status_json" | python3 -c '
import json, sys
pods = json.load(sys.stdin)["data"]["pods"]
sys.exit(0 if any(p["name"].startswith("malm-controller") for p in pods) else 1)
'; then
  record up blocked PREREQUISITE_CONTROLLER_MISSING "$started"
  block PREREQUISITE_CONTROLLER_MISSING 'The local controller is not installed, so no trial can run; a keyed `up` must enable it.'
fi
record up ok '' "$started"

# ---------------------------------------------------------------------------
# Local account (documented device sign-in, never an external key)
# ---------------------------------------------------------------------------
started="$(epoch_ms)"
# Exercise the local pages' password and approval requests. The CLI itself
# starts and redeems the device grant and stores its sign-in in Secret Service.
if ! run_streamed "$AUTH_TIMEOUT" env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u DEEPSEEK_API_KEY \
  python3 "$CLONE/.github/scripts/linux-device-login.py" \
  "$API_ORIGIN" "$ADMIN_EMAIL" "$ADMIN_ORG" <<<"$reset_url"; then
  record auth failed LOCAL_AUTH_FAILED "$started"
  fail LOCAL_AUTH_FAILED 'The documented local set-password and device approval flow failed.'
fi
unset reset_url
identity=''
if ! run_capture "$AUTH_TIMEOUT" identity malm --json \
  --api-origin "$API_ORIGIN" --allow-loopback-http --profile local whoami; then
  record auth failed LOCAL_AUTH_FAILED "$started"
  fail LOCAL_AUTH_FAILED '`malm whoami` could not verify the new local sign-in.'
fi
if [[ "$(json_field "$identity" data.email)" != "$ADMIN_EMAIL" ||
      "$(json_field "$identity" data.organization.name)" != "$ADMIN_ORG" ]]; then
  record auth failed LOCAL_AUTH_IDENTITY_MISMATCH "$started"
  fail LOCAL_AUTH_IDENTITY_MISMATCH 'The local sign-in did not return the synthetic admin and organization.'
fi
printf '%s\n' "$identity" | redact >"$ARTIFACTS/whoami.json"
record auth ok '' "$started"

# ---------------------------------------------------------------------------
# One real synthetic evaluation and its report
# ---------------------------------------------------------------------------
started="$(epoch_ms)"
mkdir -p "$EVAL_DIR"
# The fixture is a stored definition; `malm eval setup` reads an authored file,
# so copy it without the server-assigned evaluation_id.
log 'copying the supported semver-pass fixture into the isolated eval directory'
fixture="$EVAL_DIR/eval.json"
if ! python3 -c '
import json, sys
with open(sys.argv[1]) as source, open(sys.argv[2], "w") as target:
    document = json.load(source)
    document.pop("evaluation_id", None)
    json.dump(document, target, indent=2)
' "$fixture_source" "$fixture"; then
  record eval failed FIXTURE_COPY_FAILED "$started"
  fail FIXTURE_COPY_FAILED 'The synthetic fixture could not be copied.'
fi
cd "$EVAL_DIR"

setup_json=''
if ! run_capture "$SETUP_TIMEOUT" setup_json malm --json --api-origin "$API_ORIGIN" --allow-loopback-http --profile local eval setup --config "$fixture"; then
  record eval failed EVAL_SETUP_FAILED "$started"
  fail EVAL_SETUP_FAILED '`malm eval setup` failed for the synthetic fixture.'
fi
printf '%s\n' "$setup_json" | redact >"$ARTIFACTS/eval-setup.json"
evaluation_id="$(json_field "$setup_json" data.evaluation_id)"
if [[ -z "$evaluation_id" ]]; then
  record eval failed EVAL_SETUP_FAILED "$started"
  fail EVAL_SETUP_FAILED '`malm eval setup` did not return an evaluation ID.'
fi

execute_json=''
if ! run_capture "$EXECUTE_TIMEOUT" execute_json malm --json --api-origin "$API_ORIGIN" --allow-loopback-http --profile local eval execute --evaluation "$evaluation_id"; then
  record eval failed EVAL_SUBMIT_FAILED "$started"
  fail EVAL_SUBMIT_FAILED '`malm eval execute` did not submit the synthetic evaluation.'
fi
printf '%s\n' "$execute_json" | redact >"$ARTIFACTS/eval-execute.json"
execution_id="$(json_field "$execute_json" data.execution.execution_id)"
if [[ -z "$execution_id" ]]; then
  record eval failed EVAL_SUBMIT_FAILED "$started"
  fail EVAL_SUBMIT_FAILED '`malm eval execute` did not return an execution ID.'
fi
record eval ok '' "$started"

started="$(epoch_ms)"
log "watching execution $execution_id"
watch_output=''
watch_status=0
run_capture "$WATCH_TIMEOUT" watch_output malm --json --api-origin "$API_ORIGIN" --allow-loopback-http --profile local execution watch \
  --evaluation "$evaluation_id" --execution "$execution_id" --timeout "$WATCH_TIMEOUT" || watch_status=$?
printf '%s\n' "$watch_output" | redact >"$ARTIFACTS/eval-watch.json"
[[ "$watch_status" -eq 0 ]] || log "execution watch exited $watch_status; reading verified results for the verdict"

results_json=''
results_status=0
run_capture "$RESULTS_TIMEOUT" results_json malm --json --api-origin "$API_ORIGIN" --allow-loopback-http --profile local execution results \
  --evaluation "$evaluation_id" --execution "$execution_id" --check \
  --timeout "$RESULTS_TIMEOUT" || results_status=$?
printf '%s\n' "$results_json" | redact >"$ARTIFACTS/eval-results.json"

case "$results_status" in
  0)
    # A passing exit alone is not enough: the report must be terminal and its
    # identity and evidence must match the execution we submitted.
    if [[ "$(json_field "$results_json" data.status)" != 'completed' ]]; then
      record report failed EVAL_INCOMPLETE "$started"
      fail EVAL_INCOMPLETE 'The execution is not terminal: `data.status` is not `completed`.'
    fi
    if [[ "$(json_field "$results_json" data.verdict)" != 'passed' ]]; then
      record report failed EVAL_CHECKS_FAILED "$started"
      fail EVAL_CHECKS_FAILED 'The verified report verdict is not `passed`.'
    fi
    if [[ "$(json_field "$results_json" data.evidence)" != 'available' ]]; then
      record report failed EVAL_INCOMPLETE "$started"
      fail EVAL_INCOMPLETE 'The verified report has no available evidence.'
    fi
    if [[ "$(json_field "$results_json" data.evaluation_id)" != "$evaluation_id" ]]; then
      record report failed EVAL_CHECKS_FAILED "$started"
      fail EVAL_CHECKS_FAILED 'The report evaluation ID does not match the submitted evaluation.'
    fi
    if [[ "$(json_field "$results_json" data.execution_id)" != "$execution_id" ]]; then
      record report failed EVAL_CHECKS_FAILED "$started"
      fail EVAL_CHECKS_FAILED 'The report execution ID does not match the submitted execution.'
    fi
    if [[ "$(json_field "$results_json" data.process_stop)" == 'unverified' ]]; then
      record report failed EVAL_INCOMPLETE "$started"
      fail EVAL_INCOMPLETE 'Trial or reviewer processes are not proven stopped.'
    fi
    record report ok '' "$started"
    ;;
  2)
    record report failed EVAL_CHECKS_FAILED "$started"
    fail EVAL_CHECKS_FAILED 'The verified report failed its required checks.'
    ;;
  3)
    record report failed EVAL_INCOMPLETE "$started"
    fail EVAL_INCOMPLETE 'The execution did not reach a verifiable completed report.'
    ;;
  *)
    record report failed EVAL_FAILED "$started"
    fail EVAL_FAILED '`malm execution results` could not read the verified report.'
    ;;
esac

# Keep the raw evidence bundle outside the uploaded artifacts. The receipt
# records the verified HTML file's digest and size without copying its contents.
started="$(epoch_ms)"
report_directory="$EVAL_DIR/private-report"
if ! timeout --signal=TERM --kill-after=30 "$RESULTS_TIMEOUT" malm --json \
  --api-origin "$API_ORIGIN" --allow-loopback-http --profile local execution download \
  --evaluation "$evaluation_id" --execution "$execution_id" \
  --output "$report_directory" --timeout "$RESULTS_TIMEOUT" >"$EVAL_DIR/report-download.log" 2>&1; then
  record download failed REPORT_DOWNLOAD_FAILED "$started"
  fail REPORT_DOWNLOAD_FAILED 'The verified report download failed.'
fi
report_path="$report_directory/report.html"
if [[ ! -f "$report_path" || -L "$report_path" || ! -r "$report_path" || ! -s "$report_path" ]]; then
  record download failed REPORT_MISSING "$started"
  fail REPORT_MISSING 'The verified download did not provide a readable, nonempty report.html.'
fi
download_receipt="$report_directory/.malm-download.json"
if ! checked_checkpoint="$(json_field "$results_json" data.checkpoint_sha256)" ||
  [[ ! "$checked_checkpoint" =~ ^[0-9a-f]{64}$ || ! -f "$download_receipt" || -L "$download_receipt" ]]; then
  record download failed REPORT_CHECKPOINT_MISMATCH "$started"
  fail REPORT_CHECKPOINT_MISMATCH 'The checked results or downloaded evidence lack a verifiable checkpoint.'
fi
if ! python3 - "$report_path" "$download_receipt" "$evaluation_id" "$execution_id" "$checked_checkpoint" >"$ARTIFACTS/report-receipt.json" <<'PYTHON'
import hashlib
import json
from pathlib import Path
import sys

path = Path(sys.argv[1])
receipt_path = Path(sys.argv[2])
evaluation_id, execution_id, checkpoint = sys.argv[3:]
with receipt_path.open(encoding="utf-8") as receipt_file:
    receipt = json.load(receipt_file)
if (
    receipt.get("complete") is not True
    or receipt.get("evaluation_id") != evaluation_id
    or receipt.get("execution_id") != execution_id
    or receipt.get("checkpoint_sha256") != checkpoint
):
    sys.exit(1)
with path.open("rb") as report:
    digest = hashlib.file_digest(report, "sha256").hexdigest()
print(json.dumps({
    "evaluation_id": evaluation_id,
    "execution_id": execution_id,
    "checkpoint_sha256": checkpoint,
    "private_download_report": path.name,
    "private_download_report_bytes": path.stat().st_size,
    "private_download_report_sha256": digest,
}))
PYTHON
then
  rm -f -- "$ARTIFACTS/report-receipt.json"
  record download failed REPORT_CHECKPOINT_MISMATCH "$started"
  fail REPORT_CHECKPOINT_MISMATCH 'The downloaded evidence receipt does not verify the same checkpoint as the checked results.'
fi
# Publish an allowlisted summary of the one fixture requirement, not the raw
# report or any trial transcript from the evidence bundle.
if ! printf '%s' "$results_json" | python3 -c '
from html import escape
import json
from pathlib import Path
import sys

result = json.load(sys.stdin)["data"]
fixture = json.loads(Path(sys.argv[1]).read_text())
requirements = [item for scenario in fixture["scenarios"] for item in scenario["requirements"]]
expected = {
    "id": "fixture-output",
    "kind": "cli",
    "match": {"any_of": [{"prefix": ["semver", "1.2.3"]}]},
    "expect": {"exit_code": 0, "output_contains": ["1.2.3"]},
}
grading = result.get("grading")
trials = result.get("trials", [])
passed = (
    grading == {"total": 1, "passed": 1, "failed": 0, "incomplete": 0}
    if grading is not None
    else len(trials) == 1 and trials[0]["complete"] is True and trials[0]["failed"] is False
)
if requirements != [expected] or not passed:
    sys.exit(1)
evaluation_id = escape(result["evaluation_id"])
execution_id = escape(result["execution_id"])
print(f"""<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Malm Linux acceptance report</title>
<main>
<h1>Malm Linux acceptance report</h1>
<p><strong>Passed.</strong> The local server completed one trial with verified evidence.</p>
<dl><dt>Evaluation</dt><dd><code>{evaluation_id}</code></dd>
<dt>Execution</dt><dd><code>{execution_id}</code></dd></dl>
<h2>Fixture requirement</h2>
<p><code>fixture-output</code> passed. The <code>semver 1.2.3</code> command exited with code <code>0</code> and its output contained <code>1.2.3</code>.</p>
<p>The file <code>report-receipt.json</code> records the size and SHA-256 digest of the downloaded report.</p>
</main></html>""")
' "$fixture" >"$ARTIFACTS/report.html"; then
  rm -f -- "$ARTIFACTS/report.html"
  record download failed REPORT_SUMMARY_FAILED "$started"
  fail REPORT_SUMMARY_FAILED 'The verified results do not match the one-trial acceptance fixture.'
fi
record download ok '' "$started"

# ---------------------------------------------------------------------------
# Down and cleanup assertions
# ---------------------------------------------------------------------------
started="$(epoch_ms)"
log 'stopping the local server'
if ! run_streamed "$DOWN_TIMEOUT" malm server down; then
  SERVER_STARTED=0
  record down failed CLEANUP_FAILED "$started"
  fail CLEANUP_FAILED '`malm server down` failed.'
fi
SERVER_STARTED=0
SERVER_STOPPED=1
record down ok '' "$started"

started="$(epoch_ms)"
violations=()
check_empty() {
  local label="$1" output="$2"
  if [[ -n "$output" ]]; then
    violations+=("$label: $output")
  fi
}
# Docker inventory must be readable; an unreadable inventory is itself a
# cleanup failure, never silently "clean".
docker_inventory() {
  local label="$1" output='' status=0
  shift
  output="$(docker "$@" 2>/dev/null)" || status=$?
  if [[ "$status" -ne 0 ]]; then
    violations+=("$label: docker inventory unreadable (exit $status)")
  elif [[ -n "$output" ]]; then
    violations+=("$label: $output")
  fi
}
docker_inventory 'containers' ps -aq --filter 'name=k3d-malm'
docker_inventory 'volumes' volume ls -q --filter 'name=k3d-malm'
docker_inventory 'networks' network ls -q --filter 'name=k3d-malm'
check_empty 'server state directory' "$(test -e "$MALM_HOME/server" && printf 'present')"
check_empty 'server kubeconfig' "$(test -e "$MALM_HOME/server/kubeconfig" && printf 'present')"
if [[ -f "$MALM_HOME/credentials/profiles.json" ]] && grep -q '"local"' "$MALM_HOME/credentials/profiles.json"; then
  violations+=('local CLI profile: still saved')
fi
if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -q ":$PORT "; then
  violations+=("port $PORT: still listening")
fi
status_after=''
if run_capture "$AUTH_TIMEOUT" status_after malm --json server status; then
  printf '%s\n' "$status_after" | redact >"$ARTIFACTS/server-status-after-down.json"
  if [[ "$(json_field "$status_after" data.state.exists)" != 'false' ]]; then
    violations+=('server status: still records a server')
  fi
fi

if [[ "${#violations[@]}" -gt 0 ]]; then
  for violation in "${violations[@]}"; do
    log "cleanup violation: $violation"
  done
  record cleanup failed CLEANUP_FAILED "$started"
  fail CLEANUP_FAILED 'Resources remained after `malm server down`.'
fi
record cleanup ok '' "$started"

log 'acceptance passed'
finish 0
