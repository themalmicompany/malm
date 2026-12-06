#!/usr/bin/env bash
# Internal operator tool. Run from the checkout with a fresh bundle destination.
set -euo pipefail

output=${1:?expected a fresh runtime bundle directory}
if [ -e "$output" ] || [ -L "$output" ]; then
  echo 'error: runtime bundle destination already exists.' >&2
  exit 1
fi

if [ -z "${DOCKER_CONTEXT:-}" ] && [ -n "${DOCKER_HOST:-}" ]; then
  endpoint=$DOCKER_HOST
else
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$(docker context show)")
fi
case "$endpoint" in
  unix:///*) socket=${endpoint#unix://} ;;
  *) echo 'error: local runtime builds require a local Docker Unix socket.' >&2; exit 1 ;;
esac
if [ "$(uname -s)" = Darwin ]; then
  # The bind source is resolved inside the selected Docker VM.
  socket=/var/run/docker.sock
fi
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS_VERIFY DOCKER_CERT_PATH
engine=(docker --host "$endpoint")
platform=$("${engine[@]}" version --format '{{.Server.Os}}/{{.Server.Arch}}')
case "$platform" in
  linux/amd64|linux/arm64) ;;
  *) echo 'error: local runtime builds require a linux/amd64 or linux/arm64 Docker engine.' >&2; exit 1 ;;
esac
engine_id=$("${engine[@]}" info --format '{{.ID}}')
test -n "$engine_id"

work=$(mktemp -d "${TMPDIR:-/tmp}/malm-runtime-tool.XXXXXX")
container=''
cleanup() {
  if [ -n "$container" ]; then
    "${engine[@]}" rm --force "$container" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -- "$work/docker-config"

# Build using the allowlisted context and the selected daemon's local builder.
# Suppress the Docker client's implicit proxy build arguments.
proxy_args=()
for name in HTTP_PROXY HTTPS_PROXY FTP_PROXY ALL_PROXY NO_PROXY; do
  proxy_args+=(--build-arg "$name=" --build-arg "$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')=")
done
DOCKER_HOST="$endpoint" BUILDX_BUILDER=default \
  bash apps/api/scripts/build-local-artifacts.sh runtime-tool "$work/tool" "$platform" "${proxy_args[@]}"

# Separate from the build session and Docker client config. The output is copied
# back by the client, so the one-shot tool has no host directory bind mount.
container=$("${engine[@]}" --config "$work/docker-config" create --platform "$platform" \
  --init --network none --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,source=$socket,target=/var/run/docker.sock,readonly" \
  "$(cat "$work/tool/runtime-tool.iid")" "$engine_id")
"${engine[@]}" start --attach "$container"
"${engine[@]}" cp "$container:/output/bundle" "$output"
cp -- "$work/tool/runtime-tool.iid" "$output/runtime-tool.iid"
