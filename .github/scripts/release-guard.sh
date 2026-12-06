#!/usr/bin/env bash
# Resolve a release tag to an immutable commit and verify it is safe to build.
#
# This is a read-only preflight: it never mutates a working tree. It runs inside
# a checkout whose full history (main and all tags) has been fetched, and prints
# the resolved commit SHA to stdout. Every diagnostic goes to stderr.
#
#   .github/scripts/release-guard.sh --tag v1.2.3 [--expected-commit <sha>] [--main <ref>]
#
# Checks, in order:
#   1. The tag is a single v*.*.* string with no embedded newline/CR/TAB, so it
#      cannot smuggle a second line into a later shell interpolation.
#   2. The full ref refs/tags/<tag> resolves to a commit, peeling annotated tags
#      with ^{commit}. The full ref form disambiguates a tag from a same-named
#      branch.
#   3. The resolved commit is reachable from trusted main (--main, default
#      refs/remotes/origin/main): no fork or off-main commit is ever released.
#   4. When --expected-commit is given, it must resolve (peeling tag objects) to
#      the same commit. The release job passes the pushed commit for a fresh tag
#      push so a moved tag cannot redirect the build.
set -euo pipefail

usage() {
  cat <<'EOF' >&2
Usage: release-guard.sh --tag <v*.*.*> [--expected-commit <sha>] [--main <ref>]
EOF
}

fail() {
  printf 'release-guard: %s\n' "$*" >&2
  exit 1
}

tag=''
expected_commit=''
main_ref='refs/remotes/origin/main'

while [ "$#" -gt 0 ]; do
  case "$1" in
    --tag) tag=${2:?--tag needs a value}; shift 2 ;;
    --expected-commit) expected_commit=${2:-}; shift 2 ;;
    --main) main_ref=${2:?--main needs a value}; shift 2 ;;
    -h|--help) usage; exit 2 ;;
    *) usage; exit 2 ;;
  esac
done

[ -n "$tag" ] || {
  usage
  exit 2
}

# 1. One full string on a single line, shaped v*.*.*.
case "$tag" in
  *$'\n'*|*$'\r'*|*$'\t'*)
    fail "release tag must be a single-line string: '$tag'"
    ;;
esac
printf '%s' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' ||
  fail "unsupported release tag '$tag'; expected a v*.*.* tag"

# 2. Resolve the full ref, peeling annotated tags to their commit.
commit="$(git rev-parse --verify "refs/tags/${tag}^{commit}" 2>/dev/null)" ||
  fail "tag $tag does not resolve to a commit at refs/tags/$tag"

# 3. The commit must be reachable from trusted main.
git merge-base --is-ancestor "$commit" "$main_ref" 2>/dev/null ||
  fail "commit $commit is not an ancestor of $main_ref"

# 4. Optional consistency with the event's expected commit. Peeling here means a
#    tag object SHA (as some events report for annotated tags) still matches its
#    commit.
if [ -n "$expected_commit" ]; then
  expected="$(git rev-parse --verify "${expected_commit}^{commit}" 2>/dev/null)" ||
    fail "expected commit $expected_commit does not resolve to a commit"
  [ "$commit" = "$expected" ] ||
    fail "resolved commit $commit does not match expected commit $expected"
fi

printf '%s\n' "$commit"
