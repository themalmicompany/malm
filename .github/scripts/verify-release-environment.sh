#!/usr/bin/env bash
# Fails unless the `release` environment has exactly the expected reviewer, only
# `main` as a deployment branch, and no admin bypass. Read-only API calls.
#   GH_TOKEN=... verify-release-environment.sh REVIEWER_ID
set -euo pipefail
reviewer=${1:?usage: verify-release-environment.sh REVIEWER_ID}
[[ $reviewer =~ ^[1-9][0-9]*$ ]] || { echo "error: reviewer id must be a positive integer." >&2; exit 2; }
repo=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}

fail() { echo "::error::release environment: $1 Fix it in Settings > Environments > release." >&2; exit 1; }
env_json=$(gh api "repos/$repo/environments/release")

jq -e --argjson id "$reviewer" '
  [.protection_rules[] | select(.type == "required_reviewers") | .reviewers[]]
  | length == 1 and .[0].type == "User" and .[0].reviewer.id == $id
' <<< "$env_json" >/dev/null || fail "it must have exactly one required reviewer, the configured user."
jq -e '.can_admins_bypass == false' <<< "$env_json" >/dev/null \
  || fail "administrators can bypass its protection rules; turn off 'Allow administrators to bypass'."
jq -e '.deployment_branch_policy.custom_branch_policies == true' <<< "$env_json" >/dev/null \
  || fail "deployment branches must be limited to the selected branch main."
# The list endpoint answers 404 when no custom policy exists, so ask only after the check above.
gh api "repos/$repo/environments/release/deployment-branch-policies" \
  | jq -e '[.branch_policies[] | [.type, .name]] == [["branch", "main"]]' >/dev/null \
  || fail "deployment branches must be exactly the branch main."
