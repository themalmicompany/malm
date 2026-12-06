#!/usr/bin/env bash
# Bootstrap an isolated, verified `malm` CLI on a host that has only Docker,
# a POSIX shell, curl (or wget), tar, git and a SHA-256 tool. No nvm, no host
# pnpm, no global npm packages and no root/global writes.
#
# What it does:
#   1. Downloads the official Node.js distribution for the host platform/arch
#      and verifies its SHA-256 against a pinned digest (from the official
#      https://nodejs.org/dist/v22.23.5/SHASUMS256.txt manifest) BEFORE
#      extracting. The verified archive is cached under the install root and
#      re-verified on every run; a tampered cache aborts (fail closed). The
#      extracted binary is only ever produced from a this-run-verified archive,
#      and a pre-existing cache binary is never executed to "ask its version".
#   2. Builds the packed Malm CLI (pnpm build + pnpm pack) inside the repo's
#      already-pinned Docker image (node:22.23.5-bookworm-slim@sha256:be979e55…)
#      with the same frozen-lockfile recipe as apps/api/scripts/local-artifacts.Dockerfile,
#      and derives an npm integrity manifest (package-lock.json) from the
#      publishable manifest. The build context is `git archive HEAD`, so only
#      committed files are sent to Docker — never node_modules, .git, .local or
#      untracked secrets.
#   3. Installs the packed tarball into an isolated prefix with `npm ci` using
#      the shipped lockfile (so every runtime dependency, transitive and
#      platform optional binding is integrity-pinned — no floating re-resolution
#      on the host). Lifecycle scripts are skipped.
#   4. Validates `malm --version` and `malm --help` in a synthetic HOME, proving
#      the binary runs without the host keyring or any auth storage. The
#      previous working install is preserved until the replacement verifies.
#
# Usage:
#   apps/cli/tooling/bootstrap-portable.sh
#   MALM_PORTABLE_ROOT="$HOME/.cache/malm" apps/cli/tooling/bootstrap-portable.sh
#
# The isolated install lives under $MALM_PORTABLE_ROOT (default .local/malm-portable,
# which .gitignore already excludes):
#   <root>/node/   verified Node distribution (bin/node, bin/npm)
#   <root>/cache/  the hash-verified Node archive (re-verified each run)
#   <root>/cli/    installed Malm CLI (bin/malm launcher, dist/, node_modules/)
#
# Run the CLI with the isolated launcher (works from any directory, e.g. an eval
# project, because it resolves the verified Node relative to its own path):
#   "$MALM_PORTABLE_ROOT/cli/bin/malm" --version
# or on PATH:
#   PATH="$MALM_PORTABLE_ROOT/cli/bin:$MALM_PORTABLE_ROOT/node/bin:$PATH" malm --version
#
# Supported hosts: macOS (darwin) arm64/x64, Linux glibc x64/arm64. musl/Alpine
# is NOT supported (the pinned Node binaries are glibc). Linux keyring (login
# credential persistence through Secret Service/DBus) is a separate acceptance
# and is not configured by this script; `--version`/`--help` need no keyring.
#
# Scope and boundaries: this script never writes outside $MALM_PORTABLE_ROOT, its
# mktemp staging dirs and a synthetic HOME inside staging. It refuses to run as
# root, to install into a system/global prefix, or to overwrite a non-fresh,
# non-tool-owned directory. It only talks to a local Docker Unix socket and never
# honors ambient DOCKER_HOST/DOCKER_CONTEXT/BUILDX_BUILDER or credential config.
# Host tools are resolved only from trusted system/package-manager directories
# (never the ambient PATH), and proxy/git/buildx/npm overrides are scrubbed so
# the download and the Docker build run in a controlled environment.
# It does not touch auth storage, secrets, keychains or production, and it does
# not push, publish or commit anything.
set -euo pipefail
export LC_ALL=C LANG=C

# --- Trusted tool paths -------------------------------------------------------
# Every host tool is resolved from trusted system directories ONLY — never the
# ambient PATH, which a project-local `node_modules/.bin`, `~/.local/bin`, a
# relative entry or an earlier malicious entry could shadow. `/opt/homebrew/bin`
# (Apple Silicon) and `/usr/local/bin` / `/opt/local/bin` (Intel/macOS and Linux
# package managers) cover Homebrew/Docker installs; the rest are OS-owned.
# Anything reachable only elsewhere is refused (fail closed).
trusted_path="/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
PATH="$trusted_path"
export PATH

# The repo's exact supported Node version (.nvmrc, root engines, pinned image).
NODE_VERSION='22.23.5'
NODE_BASE_URL="https://nodejs.org/dist/v${NODE_VERSION}"
# Pinned SHA-256 digests from https://nodejs.org/dist/v22.23.5/SHASUMS256.txt
# (retrieved 2026-12-03). .tar.gz chosen over .tar.xz so no host xz is needed.
case "$(uname -s 2>/dev/null)/$(uname -m 2>/dev/null)" in
  Darwin/arm64 | Darwin/aarch64) FILE="node-v${NODE_VERSION}-darwin-arm64.tar.gz"
    HASH='e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d' ;;
  Darwin/x86_64 | Darwin/amd64) FILE="node-v${NODE_VERSION}-darwin-x64.tar.gz"
    HASH='c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422' ;;
  Linux/arm64 | Linux/aarch64) FILE="node-v${NODE_VERSION}-linux-arm64.tar.gz"
    HASH='8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3' ;;
  Linux/x86_64 | Linux/amd64) FILE="node-v${NODE_VERSION}-linux-x64.tar.gz"
    HASH='c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1' ;;
  *) echo "error: unsupported platform: $(uname -s) $(uname -m)" >&2; exit 2 ;;
esac

# Pinned Docker build image — identical digest to
# apps/api/scripts/local-artifacts.Dockerfile.
NODE_IMAGE="node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb"

die() { echo "error: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "required tool not found: $1"; }

# --- Safety: refuse root and system/global install targets -------------------
if [ "$(id -u)" -eq 0 ]; then
  die "refusing to run as root; use an unprivileged user"
fi

# Drop ambient runtime/registry/network/git overrides so nothing leaks into the
# verified toolchain or redirects the download or the Docker build. DOCKER_HOST,
# DOCKER_CONTEXT, BUILDX_BUILDER, DOCKER_TLS_VERIFY, DOCKER_CERT_PATH and
# DOCKER_CONFIG are deliberately preserved so the refusal checks below still see
# and reject them.
unset NODE_OPTIONS NODE_PATH NODE_REPL_EXTERNAL_MODULE 2>/dev/null || true
for _v in $(env | cut -d= -f1 | grep -E '^(npm_config_|NPM_CONFIG_|PNPM_|NPM_TOKEN|NPM_AUTH|GIT_CONFIG_|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_CEILING_DIRECTORIES|COREPACK_|BUILDKIT_|BUILDX_CONFIG|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|FTP_PROXY|http_proxy|https_proxy|all_proxy|no_proxy|ftp_proxy)'); do
  unset "$_v" 2>/dev/null || true
done

repo_root=$(git rev-parse --show-toplevel 2>/dev/null) \
  || die "run from inside a git checkout (git rev-parse failed)"
checkout=$(cd -P -- "$repo_root" && pwd -P) || die "cannot resolve checkout path"
cd -- "$checkout"

root="${MALM_PORTABLE_ROOT:-$checkout/.local/malm-portable}"
# Fast string-level refusal of obvious system/global prefixes (before any mkdir).
case "$root" in
  /|/usr|/usr/*|/opt|/opt/*|/bin|/bin/*|/sbin|/sbin/*|/etc|/etc/*|/var|/var/*|\
  /Library|/Library/*|/System|/System/*|/Applications|/Applications/*)
    die "refusing to install into a system/global prefix: $root" ;;
esac

need git; need tar; need docker
if command -v curl >/dev/null 2>&1; then fetcher=curl
elif command -v wget >/dev/null 2>&1; then fetcher=wget
else die "required tool not found: curl or wget"; fi
if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | awk '{print $1}'; }
else die "required tool not found: sha256sum or shasum"; fi

# --- Docker isolation: local Unix socket only, no ambient config/credentials ---
# Capture the real CLI config dir before any isolation (for buildx plugin only).
real_docker_dir="${DOCKER_CONFIG:-$HOME/.docker}"
[ -z "${DOCKER_HOST:-}" ]        || die "refusing ambient DOCKER_HOST (remote daemon)"
[ -z "${DOCKER_CONTEXT:-}" ]     || die "refusing ambient DOCKER_CONTEXT"
[ -z "${BUILDX_BUILDER:-}" ]     || die "refusing ambient BUILDX_BUILDER (remote builder)"
[ -z "${DOCKER_TLS_VERIFY:-}" ]  || die "refusing ambient DOCKER_TLS_VERIFY"
[ -z "${DOCKER_CERT_PATH:-}" ]   || die "refusing ambient DOCKER_CERT_PATH"
docker_endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) \
  || die "docker context inspect failed"
case "$docker_endpoint" in
  unix:///*) : ;;
  *) die "refusing non-local Docker endpoint: '$docker_endpoint' (expected unix://...)" ;;
esac

# --- musl/Alpine is unsupported (pinned Node binaries are glibc) -------------
if [ "$(uname -s)" = "Linux" ]; then
  if ls /lib/ld-musl-*.so.1 /lib64/ld-musl-*.so.1 >/dev/null 2>&1; then
    die "unsupported platform: musl libc (Alpine). This bootstrap requires glibc."
  fi
fi

# Resolve existing ancestors before creating or replacing anything. A symlink
# at the install root could otherwise redirect a rerun into an unrelated tree.
case "$root" in /*) ;; *) root="$checkout/$root" ;; esac
while [[ "$root" == */ && "$root" != / ]]; do root=${root%/}; done
case "$root/" in */../*|*/./*) die "use an install path without . or .. segments" ;; esac
[ ! -L "$root" ] || die "refusing a symlink install root: $root"
ancestor="$root"
suffix=''
while [ ! -e "$ancestor" ] && [ ! -L "$ancestor" ]; do
  suffix="/$(basename -- "$ancestor")$suffix"
  ancestor=$(dirname -- "$ancestor")
done
root_abs=$(cd -P -- "$ancestor" && pwd -P) || die "cannot resolve $ancestor"
root_abs="${root_abs%/}$suffix"
case "$root_abs" in
  ''|/|/usr|/usr/*|/opt|/opt/*|/bin|/bin/*|/sbin|/sbin/*|/etc|/etc/*|/var|/var/*|\
  /Library|/Library/*|/System|/System/*|/Applications|/Applications/*)
    die "refusing to install into a system/global prefix: $root_abs" ;;
esac
mkdir -p -- "$root_abs"
[ ! -L "$root_abs/.malm-portable" ] || die "invalid install marker"
if [ -n "$(ls -A "$root_abs")" ] && [ ! -f "$root_abs/.malm-portable" ]; then
  die "refusing: $root_abs exists, is non-empty and is not marked tool-owned (.malm-portable)"
fi
# Mark an empty root before caching so a failed first install can be retried.
touch "$root_abs/.malm-portable"

node_dir="$root_abs/node"
cli_dir="$root_abs/cli"
staging=$(mktemp -d "${TMPDIR:-/tmp}/malm-bootstrap.XXXXXX") \
  || die "cannot create staging dir"
trap 'rm -rf -- "$staging"' EXIT
# Isolated HOME for the downloader, npm and the smoke run (no ~/.curlrc,
# ~/.wgetrc, ~/.netrc, ~/.npmrc, keyrings or auth storage).
home="$staging/home"; mkdir -p -- "$home"

# Refuse symlink escapes for the paths we replace.
for _d in "$node_dir" "$cli_dir" "$root_abs/cache"; do
  [ -L "$_d" ] && die "refusing symlink target: $_d"
done

# --- 1. Verified Node distribution -------------------------------------------
archive_cache="$root_abs/cache/$FILE"
mkdir -p -- "$root_abs/cache"
[ ! -L "$archive_cache" ] || die "refusing symlink target: $archive_cache"
if [ -f "$archive_cache" ]; then
  actual=$(sha256 "$archive_cache")
  if [ "$actual" = "$HASH" ]; then
    echo "Reusing verified Node archive: $FILE"
  else
    die "checksum mismatch for cached $FILE: expected $HASH, got $actual (refusing; remove $archive_cache and retry)"
  fi
else
  echo "Downloading Node v${NODE_VERSION} (${FILE})…"
  url="$NODE_BASE_URL/$FILE"
  if [ "$fetcher" = curl ]; then
    HOME="$home" curl -q -fsSL --proto '=https' --retry 3 -o "$staging/$FILE" -- "$url" \
      || die "download failed: $url"
  else
    HOME="$home" wget --https-only -q -O "$staging/$FILE" -- "$url" \
      || die "download failed: $url"
  fi
  actual=$(sha256 "$staging/$FILE")
  if [ "$actual" != "$HASH" ]; then
    rm -f -- "$staging/$FILE"
    die "checksum mismatch for $FILE: expected $HASH, got $actual (refusing to extract)"
  fi
  echo "  sha256 OK: $HASH"
  mv -- "$staging/$FILE" "$archive_cache"
fi

# Use only the freshly verified runtime during staging and smoke tests.
mkdir -p -- "$staging/node"
tar -xzf "$archive_cache" -C "$staging/node" --strip-components=1 \
  || die "extract failed: $archive_cache"
node="$staging/node/bin/node"
echo "Node: $("$node" --version)"

# --- 2. Build the packed CLI + integrity manifest in the pinned Docker image --
echo "Building packed Malm CLI inside $NODE_IMAGE…"
context_dir="$staging/context"
mkdir -p -- "$context_dir"
git archive HEAD | tar -x -C "$context_dir" || die "git archive failed"
cat > "$context_dir/cli.Dockerfile" <<'DOCKERFILE'
FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build
# pnpm is pinned to the exact version (no range), fetched from the registry where
# npm verifies the tarball against the published dist.integrity, and installed
# with lifecycle scripts skipped (matches apps/evals build-project.ts). The
# version assertion below fails closed if the install is redirected.
RUN npm install --global --ignore-scripts pnpm@11.21.0 \
 && pnpm --version | grep -qx '11.21.0'
WORKDIR /workspace
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm rebuild esbuild
RUN pnpm --filter '@malmhq/malm...' build
RUN pnpm --dir apps/cli pack --out /workspace/malm.tgz
# Derive an npm integrity manifest (package-lock.json) from the publishable
# manifest, pinning every runtime dependency + transitive + platform optional
# binding (integrity hashes), so the host `npm ci` never re-resolves transitives.
# `pnpm pack` keeps devDependencies (workspace deps resolved to 0.0.0), so strip
# them first — the same normalization the repo's build.ts publishable manifest does.
RUN mkdir -p /publish && tar -xzf /workspace/malm.tgz -C /publish \
 && cd /publish/package \
 && node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));delete p.devDependencies;fs.writeFileSync('package.json',JSON.stringify(p,null,2)+'\n')" \
 && npm install --package-lock-only --ignore-scripts --no-audit --no-fund \
 && tar -czf /workspace/malm-cli.tgz -C /publish/package .
FROM scratch AS cli
COPY --from=build /workspace/malm-cli.tgz /malm-cli.tgz
DOCKERFILE

# Isolated Docker config: no ambient credentials (auths/credsStore), builders or
# contexts. Re-expose only the buildx plugin so `docker build` still works.
export DOCKER_CONFIG="$staging/docker-config"
mkdir -p -- "$DOCKER_CONFIG/cli-plugins"
if [ -e "$real_docker_dir/cli-plugins/docker-buildx" ]; then
  ln -s "$real_docker_dir/cli-plugins/docker-buildx" "$DOCKER_CONFIG/cli-plugins/docker-buildx"
fi
# Pin the daemon to the verified local socket.
if [ -n "$docker_endpoint" ]; then export DOCKER_HOST="$docker_endpoint"; fi
docker buildx version >/dev/null 2>&1 || die "docker buildx (BuildKit) not available; required for the build"

docker build -f "$context_dir/cli.Dockerfile" --target cli --output "type=local,dest=$staging/out" "$context_dir" \
  || die "Docker build failed"
malm_tgz="$staging/out/malm-cli.tgz"
[ -f "$malm_tgz" ] || die "packed CLI not produced: $malm_tgz"
echo "Packed CLI: $(wc -c < "$malm_tgz") bytes"

# --- 3. Install the packed CLI into staging with a locked `npm ci` -----------
echo "Installing Malm into staging and verifying…"
mkdir -p -- "$staging/cli"
tar -xzf "$malm_tgz" -C "$staging/cli" || die "extract failed: $malm_tgz"
touch "$staging/empty-npmrc"
(
  cd "$staging/cli" || exit 1
  HOME="$home" npm_config_cache="$staging/npm-cache" npm_config_userconfig="$staging/empty-npmrc" \
    "$node" "$staging/node/lib/node_modules/npm/bin/npm-cli.js" ci --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier \
    || { echo "error: npm ci failed" >&2; exit 1; }
)
[ -x "$staging/cli/dist/index.js" ] || [ -f "$staging/cli/dist/index.js" ] \
  || die "malm bundle missing dist/index.js"

# Launcher shim that always uses the verified Node (resolves relative to itself,
# so it keeps working after `cd` into an eval project).
mkdir -p -- "$staging/cli/bin"
cat > "$staging/cli/bin/malm" <<'SHIM'
#!/usr/bin/env sh
set -eu
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
root=$(CDPATH= cd -- "$script_dir/../.." && pwd -P)
exec "$root/node/bin/node" "$root/cli/dist/index.js" "$@"
SHIM
chmod +x "$staging/cli/bin/malm"

# --- 4. Validate --version and --help in a synthetic HOME --------------------
run_node() { HOME="$home" MALM_HOME="$home/.malm" \
  PATH="$staging/node/bin:$PATH" "$node" "$@"; }
version=$(run_node "$staging/cli/dist/index.js" --version) || die "malm --version failed"
echo "malm --version: $version"
run_node "$staging/cli/dist/index.js" --help >/dev/null || die "malm --help failed"
echo "malm --help: OK"

# --- 5. Replace the previous install only after both parts pass the smoke test.
# A same-filesystem staging directory is used for rollback and replacement.
[[ ! -e "$node_dir" || -d "$node_dir" ]] || die "invalid runtime path: $node_dir"
[[ ! -e "$cli_dir" || -d "$cli_dir" ]] || die "invalid CLI path: $cli_dir"
install_stage=$(mktemp -d "$root_abs/.install.XXXXXX")
install_lock="$root_abs/.install-lock"
if ! mkdir -- "$install_lock"; then
  rm -rf -- "$install_stage"
  die "another bootstrap is installing at $root_abs"
fi
install_complete=0
cleanup_install() {
  local status=$?
  if [ "$install_complete" -eq 0 ]; then
    for part in node cli; do
      if [ -e "$install_stage/old-$part" ]; then
        rm -rf -- "${root_abs:?}/${part:?}"
        mv -- "$install_stage/old-$part" "$root_abs/$part" || return "$status"
      elif [ -e "$install_stage/install-$part" ] && [ ! -e "$install_stage/$part" ]; then
        rm -rf -- "${root_abs:?}/${part:?}"
      fi
    done
  fi
  rm -rf -- "$install_stage" "$staging"
  rmdir -- "$install_lock"
  return "$status"
}
trap cleanup_install EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for part in node cli; do
  mv -- "$staging/$part" "$install_stage/$part"
  if [ -d "$root_abs/$part" ]; then
    mv -- "$root_abs/$part" "$install_stage/old-$part"
  fi
  touch "$install_stage/install-$part"
  mv -- "$install_stage/$part" "$root_abs/$part"
done

final_version=$(HOME="$home" MALM_HOME="$home/.malm" "$cli_dir/bin/malm" --version) \
  || die "installed launcher failed"
touch "$root_abs/.malm-portable"
install_complete=1
echo "launcher --version: $final_version"

echo
echo "Bootstrap complete."
echo "  Node:  $node_dir/bin/node"
echo "  Malm:  $cli_dir/bin/malm"
echo "Run it (works from any directory, e.g. an eval project):"
echo "  \"$cli_dir/bin/malm\" --version"
echo "or on PATH:"
echo "  PATH=\"$cli_dir/bin:$node_dir/bin:\$PATH\" malm --version"
echo "Linux keyring (login credential persistence) is a separate acceptance and is"
echo "not configured by this script."
