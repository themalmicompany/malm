# shellcheck shell=bash disable=SC2154
# Sourced by build-server-images.sh. Needs a `skopeo` command or function.
# Published image tags are immutable: a failed release ships the next patch.

# refuse_existing_tag REPOSITORY TAG: exit 1 if ghcr.io/<owner>/REPOSITORY:TAG
# exists, or if the registry cannot say it does not (fails closed).
refuse_existing_tag() {
  local ref=$owner/$1:$2 err
  if err=$(skopeo inspect --raw "${skopeo_auth[@]}" "docker://$ref" 2>&1 >/dev/null); then
    echo "error: IMAGE_TAG_EXISTS: $ref is already published. Published tags are never overwritten; cut the next patch version instead." >&2
    exit 1
  fi
  # shortcut: matches skopeo's registry error text, revisit if it changes wording.
  [[ $err == *'manifest unknown'* || $err == *'name unknown'* || $err == *'not found'* ]] || {
    echo "error: IMAGE_TAG_CHECK_FAILED: cannot confirm $ref is unpublished: $err" >&2
    exit 1
  }
}
