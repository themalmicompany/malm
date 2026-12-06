#!/usr/bin/env bash
# Build the sealed Malm preparation builder image from an already-sealed eval
# artifact and return a stable local tag.
#
#   build-preparation-builder.sh --artifact-dir DIR [--image TAG] [--repository REPO]
#                               [--import-k3d CLUSTER]
#
# The artifact directory is the one `apps/api/scripts/build-controller-image.sh
# --no-runtime-images --artifact-dir DIR` produces: it contains
# `.local/eval-artifact`, the sealed evaluation runtime the builder image wraps.
# The whole build runs under Docker, so a checkout needs only Docker (and, for
# `--import-k3d`, k3d); pnpm and Node run inside the pinned build image.
#
# This mirrors the CI build in `.github/workflows/controller-image.yml` and the
# local content-tag step of `apps/cli/src/server/controller-images.ts`. It
# returns a local tag only. It does NOT derive a registry reference here: the
# image ID Docker records is the image's config digest, not a registry manifest
# digest, so a `@sha256:` reference must be captured at the push site by the
# skopeo copy that already pushes the controller and compute images.
set -euo pipefail

usage() {
  cat <<'USAGE'
usage: build-preparation-builder.sh --artifact-dir DIR [--image TAG] [--repository REPO]
                                     [--platform PLATFORM] [--import-k3d CLUSTER]

  --artifact-dir DIR    the artifact directory build-controller-image.sh wrote
                        (must contain .local/eval-artifact)
  --image TAG           image tag to build (default: malm/preparation-builder:dev)
  --repository REPO     repository for the local content tag
                        (default: malm/preparation-builder)
  --platform PLATFORM   final image platform, default is the native platform
  --import-k3d CLUSTER  import the built image into a local k3d cluster
  -h, --help            show this help
USAGE
}

artifact_dir=''
image='malm/preparation-builder:dev'
repository='malm/preparation-builder'
cluster=''
platform=''
while [ $# -gt 0 ]; do
  case "$1" in
    --artifact-dir)
      artifact_dir=${2:?--artifact-dir requires an existing directory}
      shift 2
      ;;
    --image)
      image=${2:?--image requires a tag}
      shift 2
      ;;
    --repository)
      repository=${2:?--repository requires a value}
      shift 2
      ;;
    --platform)
      platform=${2:?--platform requires a value}
      shift 2
      ;;
    --import-k3d)
      cluster=${2:?--import-k3d requires a cluster name}
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$artifact_dir" ]; then
  echo "error: --artifact-dir is required." >&2
  usage >&2
  exit 2
fi
artifact_dir=$(cd "$artifact_dir" && pwd -P)

eval_artifact="$artifact_dir/.local/eval-artifact"
if [ ! -f "$eval_artifact/build-manifest.sha256" ]; then
  echo "error: no sealed eval artifact at $eval_artifact" >&2
  echo "       Run apps/api/scripts/build-controller-image.sh --no-runtime-images --artifact-dir $artifact_dir first." >&2
  exit 2
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "error: Docker is required to build $image." >&2
  exit 1
fi
if ! docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then
  echo "error: the Docker daemon is not reachable." >&2
  exit 1
fi

# Capture the image ID atomically from the build itself, so no separate inspect
# can race a concurrent rebuild. This ID is the image's config digest; it names
# the local image but is not a registry manifest digest.
iidfile=$(mktemp "${TMPDIR:-/tmp}/malm-builder-iid.XXXXXX")
trap 'rm -f -- "$iidfile"' EXIT

echo "Building $image from $eval_artifact..." >&2
# stdout is reserved for the returned tag below; build progress stays on stderr.
docker build ${platform:+--platform "$platform"} \
  --iidfile "$iidfile" \
  --file "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/Dockerfile" \
  --tag "$image" \
  "$eval_artifact" >&2

image_id=$(cat "$iidfile")
if [[ ! "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  echo "error: expected a SHA-256 image ID, got: $image_id" >&2
  exit 1
fi

# The same content tag the CLI's local server derives for controller/compute
# images (`contentImageTag` in apps/cli/src/server/images.ts): `sha-` plus the
# first 12 hex of the image ID, so a rebuild produces a new tag.
content_tag="sha-${image_id:7:12}"
docker tag "$image_id" "$repository:$content_tag"

# An optional node-local import, not a registry push: it loads the returned
# local tag into the cluster's node images. The registry copy, and the manifest
# digest it yields, remain the push site's job. k3d prints its status to stdout,
# so it is redirected to stderr to keep stdout holding only the returned tag.
if [ -n "$cluster" ]; then
  if ! command -v k3d >/dev/null 2>&1; then
    echo "error: k3d is required for --import-k3d." >&2
    exit 1
  fi
  k3d image import "$repository:$content_tag" --cluster "$cluster" >&2
fi

echo "Built $repository:$content_tag (image id $image_id)." >&2
# The local tag the caller pushes; see controller-images.ts pushImage for the
# registry manifest digest that push reports.
printf '%s\n' "$repository:$content_tag"
