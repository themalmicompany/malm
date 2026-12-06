#!/usr/bin/env bash
# Smoke-test a built controller image without a cluster.
#
#   apps/api/scripts/smoke-test-controller-image.sh [IMAGE]
#
# IMAGE defaults to malm/controller:dev. The checks cover the fixed tool paths,
# the Harbor/Kubernetes Python import, kubectl, the malm-runtime identity, the
# runtime seal, and the absence of secret-like files.
set -euo pipefail

image=${1:-malm/controller:dev}
if [ $# -gt 1 ]; then
  echo "usage: smoke-test-controller-image.sh [IMAGE]" >&2
  exit 2
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "error: Docker is required to smoke-test ${image}." >&2
  echo "       Install Docker Desktop (or the Docker Engine), start the daemon, and retry." >&2
  exit 1
fi
if ! docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then
  echo "error: the Docker daemon is not reachable." >&2
  echo "       Start Docker Desktop (or the Docker daemon) and retry." >&2
  exit 1
fi
if ! docker image inspect "$image" >/dev/null 2>&1; then
  echo "error: image ${image} is not present locally." >&2
  echo "       Build it first: apps/api/scripts/build-controller-image.sh" >&2
  exit 1
fi

run() {
  docker run --rm --entrypoint "$1" "$image" "${@:2}"
}

echo "Checking node..." >&2
node_version=$(run /usr/local/bin/node --version)
if [ "$node_version" != "v22.23.5" ]; then
  echo "error: expected node v22.23.5 at /usr/local/bin/node, found ${node_version}." >&2
  exit 1
fi
echo "  node ${node_version}"

echo "Checking Harbor and Kubernetes Python imports..." >&2
python_version=$(run /opt/malm/runtime/harbor-0.22.0/.venv/bin/python -c \
  'import harbor, kubernetes; print(kubernetes.__version__)')
if [ "$python_version" != "37.0.1" ]; then
  echo "error: expected kubernetes 37.0.1, found ${python_version}." >&2
  exit 1
fi
echo "  harbor imported, kubernetes ${python_version}"

echo "Checking kubectl..." >&2
kubectl_version=$(run /usr/local/bin/kubectl version --client)
if ! grep -q 'Client Version: v1.36.7' <<<"$kubectl_version"; then
  echo "error: expected kubectl v1.36.7, got:" >&2
  echo "$kubectl_version" >&2
  exit 1
fi
echo "  kubectl v1.36.7"

echo "Checking the malm-runtime identity..." >&2
runtime_uid=$(run /usr/bin/id -u malm-runtime)
runtime_gid=$(run /usr/bin/id -g malm-runtime)
if [ "$runtime_uid" != "2000" ] || [ "$runtime_gid" != "2000" ]; then
  echo "error: expected malm-runtime uid/gid 2000:2000, found ${runtime_uid}:${runtime_gid}." >&2
  exit 1
fi
echo "  malm-runtime ${runtime_uid}:${runtime_gid}"

echo "Checking image paths and the sealed runtime..." >&2
run /bin/sh -c '
set -eu
for path in \
  /usr/bin/tini \
  /usr/bin/flock \
  /usr/local/bin/node \
  /usr/local/bin/kubectl \
  /opt/malm/runtime/harbor-0.22.0/.venv/bin/python \
  /opt/malm/eval/package.json \
  /opt/malm/eval/build-manifest.json \
  /opt/malm/eval/build-manifest.sha256 \
  /opt/malm/eval/dist/kubernetes.js \
  /opt/malm/eval/dist/trial-capture.js \
  /opt/malm/eval/dist/eval-runtime/execution/kubernetes/kubernetes-control.py \
  /opt/malm/eval/dist/eval-runtime/execution/harbor/harbor-kubernetes-environment.py \
  /opt/malm/controller/dist/evals/executions/controller/main.js \
  /opt/malm/controller/dist/evals/executions/controller/registry.py; do
  test -f "$path" || { echo "missing ${path}" >&2; exit 1; }
done
test "$(stat -c %u /opt/malm/eval)" = 0 || {
  echo "error: /opt/malm/eval is not root-owned." >&2
  exit 1
}
if [ -n "$(find /opt/malm \( -type f -o -type d \) -perm /022 -print -quit)" ]; then
  echo "error: /opt/malm contains group- or other-writable files or directories:" >&2
  find /opt/malm \( -type f -o -type d \) -perm /022 -print >&2
  exit 1
fi
echo "  paths and runtime seal verified"
'

echo "Checking the sealed runtime inventory..." >&2
run /usr/local/bin/node --input-type=module -e '
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
const directory = "/opt/malm/eval";
// Mirrors the installed-release gate in
// apps/api/src/evals/executions/controller/release.ts.
const sealed = async (path, kind) => {
  const info = await lstat(path);
  if (info.isSymbolicLink() || (kind === "directory" ? !info.isDirectory() : !info.isFile())) {
    throw new Error("sealed runtime path has the wrong type: " + path);
  }
  if (info.uid !== 0) {
    throw new Error("sealed runtime path is not root-owned: " + path);
  }
  if (info.mode & (kind === "directory" ? 0o022 : 0o222)) {
    throw new Error("sealed runtime path is writable: " + path);
  }
};
await sealed(directory, "directory");
const manifestPath = directory + "/build-manifest.json";
await sealed(manifestPath, "file");
const text = await readFile(manifestPath, "utf8");
const expected = (await readFile(directory + "/build-manifest.sha256", "utf8")).trim();
if (createHash("sha256").update(text).digest("hex") !== expected) {
  throw new Error("build-manifest.json does not match build-manifest.sha256");
}
const manifest = JSON.parse(text);
if (manifest.node !== process.versions.node) {
  throw new Error("the runtime manifest and image Node versions differ");
}
for (const [name, ref] of Object.entries(manifest.files)) {
  if (name.startsWith("/") || name.split("/").includes("..")) {
    throw new Error("runtime inventory path escapes the runtime: " + name);
  }
  const path = resolve(directory, name);
  if (!path.startsWith(directory + sep)) {
    throw new Error("runtime inventory path escapes the runtime: " + name);
  }
  await sealed(path, "file");
  for (let parent = dirname(path); parent !== directory; parent = dirname(parent)) {
    await sealed(parent, "directory");
  }
  const bytes = await readFile(path);
  if (bytes.length !== ref.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== ref.sha256) {
    throw new Error("runtime inventory does not match: " + name);
  }
}
for (const name of [
  "dist/kubernetes.js",
  "dist/trial-capture.js",
  "dist/eval-runtime/execution/kubernetes/kubernetes-control.py",
  "dist/eval-runtime/execution/harbor/harbor-kubernetes-environment.py",
]) {
  if (!manifest.files[name]) throw new Error("runtime inventory is missing its execution/control entry: " + name);
}
console.log("  runtime inventory verified (" + Object.keys(manifest.files).length + " files), root-owned with no write bit");
'

echo "Checking the start command..." >&2
start_command=$(docker image inspect \
  --format '{{json .Config.Entrypoint}} {{json .Config.Cmd}}' "$image")
for expected in "umask 027" /usr/bin/flock --exclusive --nonblock --no-fork controller/main.js; do
  if ! grep -q -- "$expected" <<<"$start_command"; then
    echo "error: the image start command must contain ${expected}:" >&2
    echo "$start_command" >&2
    exit 1
  fi
done
image_user=$(docker image inspect --format '{{.Config.User}}' "$image")
if [ "$image_user" != "0:2000" ]; then
  echo "error: the image must run as 0:2000 (root, group malm-runtime), found ${image_user}." >&2
  exit 1
fi
echo "  starts as 0:2000 with umask 027 through flock --exclusive --nonblock --no-fork"

echo "Checking for secret-like files..." >&2
run /bin/sh -c '
set -eu
for path in \
  /root/.kube /root/.docker /root/.aws /root/.npmrc /root/.netrc \
  /etc/docker /etc/kubernetes /etc/rancher; do
  if [ -e "$path" ]; then
    echo "error: unexpected credential path ${path}" >&2
    exit 1
  fi
done
unexpected=$(find / -xdev \
  \( -path /proc -o -path /sys -o -path /dev \) -prune -o \
  -type f \( \
    -name .env -o -name ".env.*" -o \
    -iname "*kubeconfig*" -o \
    -name .npmrc -o -name .netrc -o -name .dockercfg -o \
    -name id_rsa -o -name id_ed25519 -o -name id_ecdsa \
  \) -print)
unexpected="${unexpected}$(find /opt/malm/controller /opt/malm/eval -type f \
  \( -name "*.pem" -o -name "*.key" -o -name "*.p12" \) -print)"
if [ -n "$unexpected" ]; then
  echo "error: secret-like files found in the image:" >&2
  echo "$unexpected" >&2
  exit 1
fi
echo "  no secret-like files"
'

echo "Controller image ${image} passed the smoke test." >&2
