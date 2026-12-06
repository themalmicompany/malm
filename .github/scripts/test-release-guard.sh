#!/usr/bin/env bash
# Self-check for release-guard.sh. Builds throwaway repositories, tags them in
# the ways a release can be tagged, and asserts the guard accepts normal
# annotated/lightweight tags and rejects moved, off-main, malformed and
# ambiguous tags. Run: .github/scripts/test-release-guard.sh
set -euo pipefail

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
guard="$script_dir/release-guard.sh"
[ -f "$guard" ] || {
  printf 'test-release-guard: missing guard script: %s\n' "$guard" >&2
  exit 1
}

work=$(mktemp -d "${TMPDIR:-/tmp}/release-guard-test.XXXXXX")
trap 'rm -rf -- "$work"' EXIT

fail() {
  printf 'test-release-guard: %s\n' "$*" >&2
  exit 1
}

ok() {
  printf 'ok: %s\n' "$*"
}

# make_remote <dir> creates a source repo with one commit on `main`.
make_remote() {
  local repo=$1
  mkdir -p "$repo"
  git -C "$repo" init -q -b main
  git -C "$repo" config user.email test@example.com
  git -C "$repo" config user.name 'Guard Test'
  printf 'v1\n' >"$repo/file.txt"
  git -C "$repo" add file.txt
  git -C "$repo" commit -q -m 'initial'
}

# clone <src> <dst> clones so origin/main and all tags are present locally,
# mirroring the workflow's fetch-depth: 0 checkout.
clone() {
  git clone -q "$1" "$2"
}

# commit_sha <repo> prints the current HEAD commit.
commit_sha() {
  git -C "$1" rev-parse HEAD
}

# run_guard <repo> [args...] runs the guard inside <repo> and prints its output.
run_guard() {
  local repo=$1
  shift
  (cd "$repo" && "$guard" "$@")
}

# expect_ok <repo> <expected-sha> [args...]
expect_ok() {
  local repo=$1 expected=$2
  shift 2
  local out
  out="$(run_guard "$repo" "$@")" || fail "expected success: guard $*"
  [ "$out" = "$expected" ] ||
    fail "guard $* returned '$out', expected '$expected'"
  ok "accepts: $*"
}

# expect_fail <repo> <message-substring> [args...]
expect_fail() {
  local repo=$1 needle=$2
  shift 2
  local out label
  label=$(printf '%s' "$*" | tr '\n' ' ')
  if out="$(run_guard "$repo" "$@" 2>&1)"; then
    fail "expected failure, got success: guard $label"
  fi
  case "$out" in
    *"$needle"*) : ;;
    *) fail "guard $label failed with '$out', wanted '$needle'" ;;
  esac
  ok "rejects: $label"
}

# --- normal paths -------------------------------------------------------------

# Lightweight tag pointing straight at a commit on main.
remote=$work/lightweight
make_remote "$remote"
sha=$(commit_sha "$remote")
git -C "$remote" tag v1.0.0
repo=$work/clone-lightweight
clone "$remote" "$repo"
expect_ok "$repo" "$sha" --tag v1.0.0

# Annotated tag: the guard peels to the commit, not the tag object.
remote=$work/annotated
make_remote "$remote"
sha=$(commit_sha "$remote")
git -C "$remote" tag -a v1.1.0 -m 'release 1.1.0'
tag_object=$(git -C "$remote" rev-parse refs/tags/v1.1.0)
[ "$tag_object" != "$sha" ] || fail 'annotated tag unexpectedly equal to its commit'
repo=$work/clone-annotated
clone "$remote" "$repo"
expect_ok "$repo" "$sha" --tag v1.1.0

# Expected commit match (fresh tag push reports the pushed commit).
remote=$work/expected-match
make_remote "$remote"
sha=$(commit_sha "$remote")
git -C "$remote" tag v1.2.0
repo=$work/clone-expected-match
clone "$remote" "$repo"
expect_ok "$repo" "$sha" --tag v1.2.0 --expected-commit "$sha"

# --- rejected paths -----------------------------------------------------------

# A tag pointing at a commit that is not on main must be rejected.
remote=$work/offmain
make_remote "$remote"
git -C "$remote" checkout -q -b side
printf 'side\n' >>"$remote/file.txt"
git -C "$remote" commit -qam 'side commit'
git -C "$remote" tag v2.0.0
repo=$work/clone-offmain
clone "$remote" "$repo"
expect_fail "$repo" 'not an ancestor' --tag v2.0.0

# A tag name with an embedded newline must be rejected as not single-line.
remote=$work/multiline
make_remote "$remote"
repo=$work/clone-multiline
clone "$remote" "$repo"
expect_fail "$repo" 'single-line' --tag "$(printf 'v1.0.0\necho pwned')"

# A malformed tag name must be rejected.
remote=$work/malformed
make_remote "$remote"
repo=$work/clone-malformed
clone "$remote" "$repo"
expect_fail "$repo" 'unsupported release tag' --tag not-a-tag

# A tag that does not exist must be rejected.
remote=$work/missing
make_remote "$remote"
repo=$work/clone-missing
clone "$remote" "$repo"
expect_fail "$repo" 'does not resolve to a commit' --tag v9.9.9

# An expected commit that disagrees with the tag target must be rejected.
remote=$work/expected-mismatch
make_remote "$remote"
first=$(commit_sha "$remote")
git -C "$remote" tag v1.3.0                       # tag -> first commit
printf 'second\n' >>"$remote/file.txt"
git -C "$remote" commit -qam 'second commit'
second=$(commit_sha "$remote")
[ "$second" != "$first" ] || fail 'mismatch fixture did not produce two commits'
repo=$work/clone-expected-mismatch
clone "$remote" "$repo"
expect_fail "$repo" 'does not match expected commit' \
  --tag v1.3.0 --expected-commit "$second"

# --- ambiguity ----------------------------------------------------------------

# A branch and a tag that share a name must resolve to the tag, never the branch,
# because the guard uses the full refs/tags/<tag> form.
remote=$work/ambiguous
make_remote "$remote"
tag_sha=$(commit_sha "$remote")
git -C "$remote" tag v3.0.0                       # tag -> initial commit
printf 'branch\n' >>"$remote/file.txt"
git -C "$remote" commit -qam 'branch commit'
git -C "$remote" branch v3.0.0                     # branch -> later commit
branch_sha=$(git -C "$remote" rev-parse refs/heads/v3.0.0)
[ "$branch_sha" != "$tag_sha" ] || fail 'ambiguity fixture tag and branch share a commit'
repo=$work/clone-ambiguous
clone "$remote" "$repo"
expect_ok "$repo" "$tag_sha" --tag v3.0.0

printf 'All release-guard tests passed.\n'
