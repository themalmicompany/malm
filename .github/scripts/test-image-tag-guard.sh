#!/usr/bin/env bash
# Self-check for image-tag-guard.sh with a fake skopeo. Run: .github/scripts/test-image-tag-guard.sh
set -euo pipefail
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
# shellcheck disable=SC2034 # read by the sourced guard
owner=ghcr.io/example skopeo_auth=(--authfile /auth.json)
# shellcheck source=image-tag-guard.sh
source "$here/image-tag-guard.sh"

# run_guard FAKE_STDERR FAKE_STATUS: prints "<exit> <stderr>" of the guard.
run_guard() {
  (
    skopeo() { printf '%s\n' "$FAKE_ERR" >&2; return "$FAKE_STATUS"; }
    FAKE_ERR=$1 FAKE_STATUS=$2 refuse_existing_tag malm-api 1.0.0-amd64
  ) 2>&1 && echo "exit 0" || echo "exit $?"
}
expect() { # name expected-substring output
  [[ $3 == *"$2"* ]] || { printf 'FAIL %s: want %q in %q\n' "$1" "$2" "$3" >&2; exit 1; }
  printf 'ok: %s\n' "$1"
}
expect 'existing tag is refused' 'IMAGE_TAG_EXISTS: ghcr.io/example/malm-api:1.0.0-amd64' "$(run_guard '' 0)"
expect 'refusal exits 1' 'exit 1' "$(run_guard '' 0)"
expect 'missing tag passes' 'exit 0' "$(run_guard 'manifest unknown: manifest unknown' 1)"
expect 'missing repository passes' 'exit 0' "$(run_guard 'name unknown: repository not found' 1)"
expect 'unreadable registry fails closed' 'IMAGE_TAG_CHECK_FAILED' "$(run_guard 'denied: permission_denied' 1)"
