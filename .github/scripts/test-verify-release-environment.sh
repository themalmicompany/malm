#!/usr/bin/env bash
# Self-check for verify-release-environment.sh with a fake gh serving fixtures.
# Run: .github/scripts/test-verify-release-environment.sh
set -euo pipefail
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/verify-env-test.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
cat > "$work/gh" <<'SH'
#!/usr/bin/env bash
case "$2" in
  */deployment-branch-policies) cat "$FIXTURE_DIR/policies.json" ;;
  *) cat "$FIXTURE_DIR/env.json" ;;
esac
SH
chmod +x "$work/gh"

good_env='{"can_admins_bypass":false,"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true},
  "protection_rules":[{"type":"required_reviewers","reviewers":[{"type":"User","reviewer":{"id":7}}]}]}'
good_policies='{"branch_policies":[{"type":"branch","name":"main"}]}'

# check NAME EXPECTED_EXIT ENV_JSON POLICIES_JSON [MESSAGE_FRAGMENT]
check() {
  printf '%s' "$3" > "$work/env.json"; printf '%s' "$4" > "$work/policies.json"
  local out status=0
  out=$(PATH="$work:$PATH" FIXTURE_DIR=$work GITHUB_REPOSITORY=o/r "$here/verify-release-environment.sh" 7 2>&1) || status=$?
  [ "$status" = "$2" ] && [[ $out == *"${5:-}"* ]] || { printf 'FAIL %s: exit %s, output: %s\n' "$1" "$status" "$out" >&2; exit 1; }
  printf 'ok: %s\n' "$1"
}
check 'compliant environment passes' 0 "$good_env" "$good_policies"
check 'admin bypass fails' 1 "${good_env/\"can_admins_bypass\":false/\"can_admins_bypass\":true}" "$good_policies" 'administrators can bypass'
check 'no branch policy fails' 1 "${good_env/\"custom_branch_policies\":true/\"custom_branch_policies\":false}" "$good_policies" 'limited to the selected branch main'
check 'extra branch fails' 1 "$good_env" '{"branch_policies":[{"type":"branch","name":"main"},{"type":"branch","name":"dev"}]}' 'exactly the branch main'
check 'tag policy instead of main fails' 1 "$good_env" '{"branch_policies":[{"type":"tag","name":"main"}]}' 'exactly the branch main'
check 'wrong reviewer fails' 1 "${good_env/\"id\":7/\"id\":8}" "$good_policies" 'exactly one required reviewer'
