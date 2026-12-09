#!/usr/bin/env bash
# Build a local release packet from the final main commit. No registry writes.
set -euo pipefail

fail() { printf 'rebuild-artifacts: %s\n' "$*" >&2; exit 1; }

if [ "$#" -ne 4 ]; then
  fail "usage: $0 FINAL_SHA SESSION_1_MERGE_SHA RELEASE_TAG NEW_OUTPUT_DIR"
fi
final_sha=$1
candidate_sha=$2
tag=$3
output_arg=$4
for sha in "$final_sha" "$candidate_sha"; do
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || fail "use full lowercase commit SHAs"
done
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "expected a vMAJOR.MINOR.PATCH release tag"
version=${tag#v}

root=$(git rev-parse --show-toplevel)
cd "$root"
# The accepted SHA must stay in remote main history, not be its current tip:
# main may advance after acceptance without invalidating that release packet.
fetch_remote_main() {
  git fetch --quiet --no-tags origin refs/heads/main || return
  git rev-parse --verify 'FETCH_HEAD^{commit}'
}
require_final_on_remote_main() {
  local main_sha
  main_sha=$(fetch_remote_main) || fail "cannot read remote main from origin"
  git cat-file -e "$final_sha^{commit}" 2>/dev/null ||
    fail "final SHA is not available locally; fetch remote main first"
  git merge-base --is-ancestor "$final_sha" "$main_sha" ||
    fail "final SHA is not in remote main history"
}
require_final_on_remote_main
git merge-base --is-ancestor "$candidate_sha" "$final_sha" ||
  fail "session 1 candidate merge is missing from the final SHA"

# A release version may be rebuilt for its original commit only.
tag_refs=$(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}")
if [ -n "$tag_refs" ]; then
  tag_sha=$(awk 'END { print $1 }' <<<"$tag_refs")
  [ "$tag_sha" = "$final_sha" ] || fail "$tag already belongs to a different commit"
fi

output_parent=$(cd -- "$(dirname -- "$output_arg")" && pwd -P)
output="$output_parent/$(basename -- "$output_arg")"
case "$output/" in "$root/"*) fail "put artifacts outside the source checkout" ;; esac
[ ! -e "$output" ] && [ ! -L "$output" ] || fail "output already exists: $output"

umask 077
stage=$(mktemp -d "$output_parent/.malm-release.XXXXXX")
scratch=$(mktemp -d "${TMPDIR:-/tmp}/malm-release.XXXXXX") || { rmdir -- "$stage"; exit 1; }
source_dir="$scratch/source"
cleanup() {
  if [ -e "$source_dir/.git" ]; then
    git -C "$root" worktree remove --force "$source_dir" || :
  fi
  rm -rf -- "$scratch" "$stage"
}
trap cleanup EXIT
git worktree add --detach "$source_dir" "$final_sha"
cd "$source_dir"

cli_version=$(node -p "require('./apps/cli/package.json').version")
[ "$cli_version" = "$version" ] || fail "CLI version is $cli_version, expected $version"
# Copy only the matching release section. The release PR owns the changelog.
# Release notes live in the docs changelog; older releases kept CHANGELOG.md.
changelog=docs/site/project/changelog.mdx
[ -f "$changelog" ] || changelog=CHANGELOG.md
[ -f "$changelog" ] || changelog=apps/cli/CHANGELOG.md
awk -v prefix="## [$version]" '
  index($0, prefix) == 1 { found = 1 }
  found && /^## / && index($0, prefix) != 1 { exit }
  found { print }
  END { if (!found) exit 1 }
' "$changelog" > "$stage/CHANGELOG.md" ||
  fail "the final SHA has no CLI changelog section for $version"

pnpm install --frozen-lockfile --ignore-scripts
# The rebuild never pushes images, so it packs the placeholder manifest.
jq --arg v "$version" '.version = $v' fixtures/server-images/placeholder.json > "$scratch/server-images.json"
node --experimental-strip-types apps/cli/release/prepare-release.ts \
  --contract .github/release-contract.json --tag "$tag" --output-dir "$stage/npm" \
  --server-images "$scratch/server-images.json"
tar -tzf "$stage/npm/"*.tgz > "$stage/npm/files.txt"

helm lint charts/malm
helm package charts/malm --version "$version" --app-version "$version" --destination "$stage"
cat > "$stage/local-images.yaml" <<VALUES
image:
  tag: release-$final_sha
controller:
  image:
    tag: release-$final_sha
VALUES
helm template malm "$stage/malm-$version.tgz" -f "$stage/local-images.yaml" >/dev/null

api_image="malm/api:release-$final_sha"
controller_image="malm/controller:release-$final_sha"
compute_image="malm/eval/compute:release-$final_sha"
builder_image="malm/preparation-builder:release-$final_sha"
apps/api/scripts/build-local-artifacts.sh api "$scratch/api"
docker build --label "org.opencontainers.image.revision=$final_sha" \
  -f apps/api/Dockerfile -t "$api_image" "$scratch/api/api-artifact"
mkdir "$scratch/controller"
apps/api/scripts/build-controller-image.sh --image "$controller_image" \
  --no-runtime-images --artifact-dir "$scratch/controller"
apps/api/scripts/smoke-test-controller-image.sh "$controller_image"
eval_artifact="$scratch/controller/.local/eval-artifact"
runtime_sha256=$(cat "$eval_artifact/build-manifest.sha256")
[[ "$runtime_sha256" =~ ^[a-f0-9]{64}$ ]] ||
  fail "the sealed eval runtime manifest is not a SHA-256 digest"
docker build --label "org.opencontainers.image.revision=$final_sha" \
  --build-arg "MALM_EVAL_RELEASE_SHA256=$runtime_sha256" \
  -f infra/kubernetes/trials/runtime/Dockerfile -t "$compute_image" "$eval_artifact"
builder_tag=$(infra/kubernetes/preparation/build-preparation-builder.sh \
  --artifact-dir "$scratch/controller" \
  --image "$builder_image" \
  --repository malm/preparation-builder)
[[ "$builder_tag" =~ ^malm/preparation-builder:sha-[0-9a-f]{12}$ ]] ||
  fail "the preparation builder returned an unexpected local tag: $builder_tag"

images=("$api_image" "$controller_image" "$compute_image" "$builder_image")
: > "$stage/image-ids.txt"
for image in "${images[@]}"; do
  inspect=$(docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image") ||
    fail "cannot inspect $image"
  printf '%s %s\n' "$image" "$inspect" >> "$stage/image-ids.txt"
done
docker image save "${images[@]}" > "$stage/images.tar"
printf 'final_sha=%s\ncandidate_merge_sha=%s\nrelease_tag=%s\nruntime_sha256=%s\n' \
  "$final_sha" "$candidate_sha" "$tag" "$runtime_sha256" > "$stage/source.txt"
(
  cd "$stage"
  shasum -a 256 CHANGELOG.md "malm-$version.tgz" images.tar image-ids.txt local-images.yaml source.txt npm/* > SHA256SUMS
)

require_final_on_remote_main
# An exclusive mkdir makes retrying with the same output safe.
mkdir -- "$output"
if ! python3 -c 'import os, sys; os.replace(sys.argv[1], sys.argv[2])' "$stage" "$output"; then
  rmdir -- "$output"
  fail "failed to finish writing $output"
fi
printf 'Release packet: %s\n' "$output"
