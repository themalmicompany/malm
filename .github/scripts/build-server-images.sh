#!/usr/bin/env bash
# Build the sealed server image set `malm server up` builds today, for this
# runner's architecture, and write its per-architecture manifest.
#
#   .github/scripts/build-server-images.sh --version V --output FILE --subjects FILE [--push]
#
# It reuses the same scripts as apps/cli/src/server/controller-images.ts:
# runtime catalog -> controller with the catalog sealed in -> compute and
# preparation builder from the sealed artifact -> API. Every image is saved and
# copied with the CLI's pinned skopeo. Without --push the copy goes to a local
# directory, which yields the same manifest digest a push would, and nothing
# leaves the runner. With --push each image goes to ghcr.io/themalmicompany
# (the caller has already logged in to ghcr.io). --push refuses to overwrite a
# tag that already exists (IMAGE_TAG_EXISTS); a failed release ships the next patch.
set -euo pipefail
# A failed copy inside $(...) must stop the script, not yield an empty digest.
shopt -s inherit_errexit

owner=ghcr.io/themalmicompany
registry_image=registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373

version='' output='' subjects='' push=0
while [ $# -gt 0 ]; do
  case "$1" in
    --version) version=${2:?--version requires a value}; shift 2 ;;
    --output) output=${2:?--output requires a path}; shift 2 ;;
    --subjects) subjects=${2:?--subjects requires a path}; shift 2 ;;
    --push) push=1; shift ;;
    *) echo "error: unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$version" ] && [ -n "$output" ] && [ -n "$subjects" ] || {
  echo 'error: pass --version, --output and --subjects.' >&2
  exit 2
}

case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "error: unsupported architecture $(uname -m)." >&2; exit 2 ;;
esac
platform=linux/$arch

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"
# One source for the pinned skopeo: the CLI's own push tool.
skopeo_image=$(sed -n "s/^  '\(quay\.io\/skopeo\/stable:[^']*\)';\$/\1/p" apps/cli/src/server/images.ts)
[ -n "$skopeo_image" ] || { echo 'error: no pinned skopeo image found.' >&2; exit 1; }

work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/malm-server-images.XXXXXX")
trap 'docker rm --force malm-ci-registry >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
mkdir -- "$work/images" "$work/push"
: > "$subjects"
: > "$subjects.layers"

# --- A CI-local registry that, like the local server's, demands a client certificate.
pki=$work/push
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -subj /CN=malm-ci-ca -keyout "$work/ca.key" -out "$pki/ca.crt" 2>/dev/null
leaf() { # name key-file cert-file extensions
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -subj "/CN=$1" -keyout "$2" -out "$work/$1.csr" 2>/dev/null
  openssl x509 -req -in "$work/$1.csr" -CA "$pki/ca.crt" -CAkey "$work/ca.key" -CAcreateserial \
    -days 1 -extfile <(printf '%s\n' "$4") -out "$3" 2>/dev/null
}
leaf server "$work/server.key" "$work/server.crt" $'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth'
leaf client "$pki/client.key" "$pki/client.cert" 'extendedKeyUsage=clientAuth'
# The registry container reads the server key as another user.
chmod 644 "$work/server.key" "$pki"/*
docker run --detach --name malm-ci-registry --network host \
  --volume "$work/server.crt:/pki/server.crt:ro" --volume "$work/server.key:/pki/server.key:ro" \
  --volume "$pki/ca.crt:/pki/ca.crt:ro" \
  --env REGISTRY_HTTP_ADDR=127.0.0.1:5000 \
  --env REGISTRY_HTTP_TLS_CERTIFICATE=/pki/server.crt --env REGISTRY_HTTP_TLS_KEY=/pki/server.key \
  --env REGISTRY_HTTP_TLS_CLIENTCAS_0=/pki/ca.crt \
  "$registry_image" >/dev/null
for _ in $(seq 30); do
  curl --fail --silent --cacert "$pki/ca.crt" --cert "$pki/client.cert" --key "$pki/client.key" \
    https://localhost:5000/v2/ >/dev/null && break
  sleep 1
done
curl --fail --silent --cacert "$pki/ca.crt" --cert "$pki/client.cert" --key "$pki/client.key" \
  https://localhost:5000/v2/ >/dev/null

# --- Copy helpers.
authfile=()
if [ "$push" = 1 ]; then
  authfile=(--volume "$HOME/.docker/config.json:/auth.json:ro")
  skopeo_auth=(--authfile /auth.json)
else
  skopeo_auth=()
fi
skopeo() {
  docker run --rm --network host --user "$(id -u):$(id -g)" \
    --volume "$work/images:/images" --volume "$pki:/etc/malm-push:ro" "${authfile[@]}" \
    "$skopeo_image" "$@"
}
source "$root/.github/scripts/image-tag-guard.sh"
source "$root/.github/scripts/layer-compression-guard.sh"
# copy_out REPOSITORY TAG SOURCE [skopeo flags...]: prints the copied manifest digest.
copy_out() {
  local repository=$1 tag=$2 source=$3 destination compress=()
  shift 3
  if [ "$push" = 1 ]; then
    refuse_existing_tag "$repository" "$tag"
    destination=docker://$owner/$repository:$tag
  else
    # A registry push gzips uncompressed layers; dir: needs the flag to do the same,
    # so the size report below matches what a push stores.
    destination=dir:/images/out
    compress=(--dest-compress)
  fi
  rm -rf -- "$work/images/out" "$work/images/digest"
  skopeo copy --quiet "${compress[@]}" "${skopeo_auth[@]}" --digestfile /images/digest "$@" "$source" "$destination"
  local copied
  copied=$(cat "$work/images/digest")
  [[ $copied =~ ^sha256:[a-f0-9]{64}$ ]] || { echo "error: no digest for $repository." >&2; exit 1; }
  # Without --push, record each layer's compressed size for the workflow's size report.
  [ "$push" = 1 ] || jq -r --arg name "$repository:$tag" '.layers[] | [$name, .digest, .size] | @tsv' \
    "$work/images/out/manifest.json" >> "$subjects.layers"
  rm -rf -- "$work/images/out" "$work/images/digest"
  printf '%s  %s/%s\n' "${copied#sha256:}" "$owner" "$repository" >> "$subjects"
  printf '%s\n' "$copied"
}
# copy_built NAME LOCAL_IMAGE: copy a locally built image, tagged <version>-<arch>.
copy_built() {
  local digest
  docker save --output "$work/images/image.tar" "$2"
  digest=$(copy_out "malm-$1" "$version-$arch" docker-archive:/images/image.tar)
  rm -f -- "$work/images/image.tar"
  printf '%s/malm-%s@%s\n' "$owner" "$1" "$digest"
}

# Fail before the long builds if a release tag is already published.
if [ "$push" = 1 ]; then
  for name in controller compute preparation-builder api; do refuse_existing_tag "malm-$name" "$version-$arch"; done
fi

# --- Runtime catalog, published to the CI-local registry exactly as the CLI does.
bundle=$work/runtime-bundle
bash apps/api/scripts/build-local-runtime.sh "$bundle"
catalog=$bundle/runtime-images.json
catalog_sha=$(sha256sum "$catalog" | cut -d' ' -f1)
[ "$(jq -r .platform "$catalog")" = "$platform" ] || { echo "error: catalog is not $platform." >&2; exit 1; }
docker run --rm --network host --platform "$platform" --entrypoint python3 \
  --volume "$bundle:/runtime-bundle:ro" --volume "$pki:/etc/malm-push:ro" \
  "$(cat "$bundle/runtime-tool.iid")" \
  infra/images/publish-local-runtime-images.py /runtime-bundle https://localhost:5000 "$catalog_sha"
# Fail before anything is pushed if a runtime layer is uncompressed.
while read -r image_id; do
  require_compressed_layers "docker://localhost:5000/malm/runtime/${image_id#sha256:}@$image_id" \
    --cert-dir /etc/malm-push --tls-verify=true
done < <(jq -r '.images[].image_id' "$catalog")
runtime_images='[]'
# The CLI picks an eval's images by the agent CLIs each one carries.
while IFS=$'\t' read -r kind image_id installations; do
  hex=${image_id#sha256:}
  digest=$(copy_out malm-runtime "$version-$arch-${hex:0:12}" \
    "docker://localhost:5000/malm/runtime/$hex@$image_id" \
    --preserve-digests --src-cert-dir /etc/malm-push --src-tls-verify=true)
  [ "$digest" = "$image_id" ] || { echo "error: runtime image $image_id changed digest." >&2; exit 1; }
  runtime_images=$(jq -c --arg kind "$kind" --arg digest "$digest" --arg owner "$owner" \
    --arg installations "$installations" \
    '. + [{kind: $kind, reference: "\($owner)/malm-runtime@\($digest)", digest: $digest,
      installations: ($installations | split(","))}]' \
    <<< "$runtime_images")
done < <(jq -r '.images[] | [(if .kind == "agent" then "agent" else "reviewer" end), .image_id,
  (.installations | join(","))] | @tsv' "$catalog")

# --- Controller (catalog sealed), compute and preparation builder.
artifacts=$work/artifacts
mkdir "$artifacts"
bash apps/api/scripts/build-controller-image.sh --image malm/controller:ci \
  --compute-image malm/eval/compute:ci --platform "$platform" \
  --runtime-images "$catalog" --artifact-dir "$artifacts"
cmp "$artifacts/.local/eval-artifact/dist/eval-runtime/preparation/runtime/runtime-images.json" "$catalog"
eval_artifact=$artifacts/.local/eval-artifact
runtime_sha=$(tr -d '[:space:]' < "$eval_artifact/build-manifest.sha256")
[[ $runtime_sha =~ ^[a-f0-9]{64}$ ]]
# stdout is only the content tag.
builder_image=$(bash infra/kubernetes/preparation/build-preparation-builder.sh \
  --artifact-dir "$artifacts" --platform "$platform" --image malm/preparation-builder:ci \
  --repository malm/preparation-builder)

# --- API.
bash apps/api/scripts/build-local-artifacts.sh api "$work/api"
docker build --file apps/api/Dockerfile --tag malm/api:ci "$work/api/api-artifact"

# --- Copy the built images and write this architecture's manifest.
controller=$(copy_built controller malm/controller:ci)
compute=$(copy_built compute malm/eval/compute:ci)
builder=$(copy_built preparation-builder "$builder_image")
api=$(copy_built api malm/api:ci)
jq -n --arg platform "$platform" --arg api "$api" --arg controller "$controller" \
  --arg compute "$compute" --arg builder "$builder" --arg runtime_sha256 "$runtime_sha" \
  --arg runtime_catalog_sha256 "$catalog_sha" --argjson runtime_images "$runtime_images" \
  '{platform: $platform, api: $api, controller: $controller, compute: $compute, builder: $builder,
    runtime_images: $runtime_images, runtime_sha256: $runtime_sha256,
    runtime_catalog_sha256: $runtime_catalog_sha256}' > "$output"
