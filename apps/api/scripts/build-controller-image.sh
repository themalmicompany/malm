#!/usr/bin/env bash
# Build the Kubernetes trial controller image.
#
#   apps/api/scripts/build-controller-image.sh [--image TAG] [--compute-image TAG] [--platform PLATFORM]
#                                              [--import-k3d CLUSTER]
#                                              [--runtime-images PATH | --no-runtime-images]
#
# The controller and evaluation artifacts are built together in a fresh context.
# The compute image is built first from the evaluation artifact; the controller
# image is built on top of it, so both are tagged by this script. Exit status 3
# means the compute image build failed.
set -euo pipefail

usage() {
  cat <<'USAGE'
usage: build-controller-image.sh [--image TAG] [--compute-image TAG] [--platform PLATFORM]
                                 [--import-k3d CLUSTER]
                                 [--runtime-images PATH | --no-runtime-images]
                                 [--artifact-dir PATH]

  --image TAG           image tag (default: malm/controller:dev)
  --compute-image TAG   compute image tag (default: malm/eval/compute:dev)
  --platform PLATFORM   final image platform (default: the Docker host's native platform)
  --import-k3d CLUSTER  import the image into a local k3d cluster
  --runtime-images PATH seal an existing runtime-images.json into the evaluation runtime
  --no-runtime-images   build without a runtime-image catalog (no reviewer launches)
  --artifact-dir PATH   retain the artifact context in this existing empty directory
  -h, --help            show this help
USAGE
}

image=malm/controller:dev
compute_image=malm/eval/compute:dev
platform=""
cluster=''
runtime_images=''
no_runtime_images=0
artifact_dir=''
while [ $# -gt 0 ]; do
  case "$1" in
    --image)
      image=${2:?--image requires a tag}
      shift 2
      ;;
    --compute-image)
      compute_image=${2:?--compute-image requires a tag}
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
    --runtime-images)
      runtime_images=${2:?--runtime-images requires a path}
      shift 2
      ;;
    --no-runtime-images)
      no_runtime_images=1
      shift
      ;;
    --artifact-dir)
      artifact_dir=$(cd "${2:?--artifact-dir requires an existing directory}" && pwd -P)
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

if [ -n "$runtime_images" ] && [ "$no_runtime_images" = 1 ]; then
  echo "error: pass either --runtime-images or --no-runtime-images, not both." >&2
  exit 2
fi
if [ -z "$runtime_images" ] && [ "$no_runtime_images" = 0 ]; then
  echo "error: no runtime-image catalog given." >&2
  echo "       The release workflow builds runtime-images.json with R2 credentials and" >&2
  echo "       refuses to serve reviews without it. Pass --runtime-images PATH to seal" >&2
  echo "       an existing catalog, or --no-runtime-images for a build-only image." >&2
  exit 2
fi
if [ -n "$runtime_images" ]; then
  if [ ! -f "$runtime_images" ]; then
    echo "error: runtime-image catalog not found: ${runtime_images}" >&2
    exit 2
  fi
  runtime_images="$(cd "$(dirname "$runtime_images")" && pwd)/$(basename "$runtime_images")"
fi

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
cd "$root"

if ! command -v docker >/dev/null 2>&1; then
  echo "error: Docker is required to build ${image}." >&2
  echo "       Install Docker Desktop (or the Docker Engine), start the daemon, and retry." >&2
  exit 1
fi
if ! docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then
  echo "error: the Docker daemon is not reachable." >&2
  echo "       Start Docker Desktop (or the Docker daemon) and retry." >&2
  exit 1
fi
if [ -z "$artifact_dir" ]; then
  artifact_dir=$(mktemp -d "${TMPDIR:-/tmp}/malm-controller.XXXXXX")
  trap 'rm -rf -- "$artifact_dir"' EXIT
fi

echo "Building the locked controller and evaluation artifacts..." >&2
if [ -n "$runtime_images" ]; then
  echo "Sealing the runtime-image catalog from ${runtime_images}..." >&2
else
  echo "Building without a runtime-image catalog; reviewers cannot launch." >&2
fi
bash apps/api/scripts/build-local-artifacts.sh controller "$artifact_dir/.local" "$runtime_images"

eval_artifact="$artifact_dir/.local/eval-artifact"
runtime_sha256=$(tr -d '[:space:]' < "$eval_artifact/build-manifest.sha256")
if [[ ! $runtime_sha256 =~ ^[a-f0-9]{64}$ ]]; then
  echo "error: the sealed eval runtime manifest is not a SHA-256 digest." >&2
  exit 1
fi
echo "Building ${compute_image} for ${platform:-the native platform}..." >&2
docker build ${platform:+--platform "$platform"} \
  --build-arg "MALM_EVAL_RELEASE_SHA256=$runtime_sha256" \
  --file "$root/infra/kubernetes/trials/runtime/Dockerfile" \
  --tag "$compute_image" \
  "$eval_artifact" || exit 3

echo "Building ${image} for ${platform:-the native platform}..." >&2
docker build ${platform:+--platform "$platform"} \
  --build-arg "COMPUTE_IMAGE=$compute_image" \
  --file "$root/apps/api/controller.Dockerfile" \
  --tag "$image" \
  "$artifact_dir"

if [ -n "$cluster" ]; then
  if ! command -v k3d >/dev/null 2>&1; then
    echo "error: k3d is required for --import-k3d." >&2
    echo "       Install k3d and retry, or omit --import-k3d." >&2
    exit 1
  fi
  k3d image import "$image" --cluster "$cluster"
fi

echo "Built ${image}." >&2
