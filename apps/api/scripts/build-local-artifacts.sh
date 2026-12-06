#!/usr/bin/env bash
# Run from the source checkout root. Export only the finished image inputs.
set -euo pipefail

target=${1:?expected api, controller, or runtime-tool}
output=${2:?expected a new artifact directory}
runtime_images=${3:-}
case "$target" in
  api) artifacts=(api-artifact) ;;
  controller) artifacts=(controller-artifact eval-artifact) ;;
  runtime-tool)
    artifacts=(runtime-tool.iid)
    platform=${3:?expected the native Docker platform}
    case "$platform" in linux/amd64|linux/arm64) ;; *) exit 2 ;; esac
    shift 3
    runtime_images=''
    ;;
  *) echo "error: unknown artifact build target: $target" >&2; exit 2 ;;
esac

work="$output.building"
if ! (umask 077; mkdir -- "$work"); then
  if [ -d "$work" ]; then
    echo "error: build staging directory already exists: $work. If no build is using it, remove it and retry." >&2
  fi
  exit 1
fi
trap 'rm -rf -- "$work"' EXIT
if [ -e "$output" ] || [ -L "$output" ]; then
  echo "error: artifact directory already exists: $output" >&2
  exit 1
fi

mkdir -- "$work/export"

checkout=$(pwd -P)
# The container receives index metadata only, without mounting the checkout.
checkout_git_dir() {
  local git_dir=.git backlink
  [ ! -L .git ] || return 1
  if [ -f .git ]; then
    IFS= read -r git_dir < .git || return 1
    case "$git_dir" in
      'gitdir: '?*) git_dir=${git_dir#gitdir: } ;;
      *) return 1 ;;
    esac
    case "$git_dir" in /*) ;; *) git_dir="$checkout/$git_dir" ;; esac
    # Linked worktrees record the path back to their own .git file.
    [ -f "$git_dir/gitdir" ] || return 1
    IFS= read -r backlink < "$git_dir/gitdir" || return 1
    case "$backlink" in /*) ;; *) backlink="$git_dir/$backlink" ;; esac
    [ "${backlink##*/}" = .git ] &&
      [ "$(cd -P -- "${backlink%/*}" && pwd -P)" = "$checkout" ] || return 1
  fi
  [ -f "$git_dir/index" ] && [ ! -L "$git_dir/index" ] || return 1
  printf '%s\n' "$git_dir"
}
if ! git_dir=$(checkout_git_dir); then
  echo "error: build from a Malm Git checkout with a populated index." >&2
  exit 1
fi
dockerfile=apps/api/scripts/local-artifacts.Dockerfile
# Same pinned Go image as infra/kubernetes/trials/runtime/Dockerfile.
git_image=mirror.gcr.io/library/golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34
list_tracked_files() {
  if [ "$target" = runtime-tool ]; then
    set -- infra/images/local-runtime-images.ts infra/images/runtime-images.ts \
      infra/images/runtime_images.py infra/images/publish-local-runtime-images.py
  else
    set --
  fi
  docker run --rm --interactive --network none "$git_image" \
    sh -eu -c 'export LC_ALL=C
      cd "$(mktemp -d)"
      git init -q checkout
      tar -xf - -C checkout/.git
      # Return Git errors separately from Docker diagnostics.
      git -C checkout ls-files --cached -z -- "$@" 2>git-error || { cat git-error; exit 42; }
      cat git-error >&2' sh \
    package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json "$dockerfile" \
    ':(glob)apps/*/package.json' ':(glob)packages/*/package.json' \
    ':(glob)packages/*/tsconfig.json' ':(glob)packages/*/src/**' \
    ':(glob)apps/api/build*.ts' apps/api/esbuild.ts apps/api/tsconfig.json apps/api/Dockerfile \
    apps/api/deployment/package.json apps/api/deployment/package-lock.json \
    ':(glob)apps/api/migrations-next/*.sql' ':(glob)apps/api/migrations-next/meta/*.json' apps/api/src \
    ':(glob)apps/evals/build*.ts' ':(glob)apps/evals/tsconfig*.json' \
    apps/evals/deployment/package.json apps/evals/deployment/package-lock.json apps/evals/src \
    "$@" \
    < "$work/index.tar" > "$work/tracked"
}

# Keep the same index snapshot if Git needs a second pass for a split index.
# --no-xattrs stops macOS xattrs becoming PAX headers buildx cannot read.
COPYFILE_DISABLE=1 tar -cf "$work/index.tar" --no-xattrs --no-recursion -C "$git_dir" index
list_tracked_files || {
  status=$?
  [ "$status" -eq 42 ] || exit "$status"
  missing_shared_index='^fatal: \.git/(sharedindex\.[0-9a-f]{40}): index file open failed: No such file or directory$'
  if ! [[ $(< "$work/tracked") =~ $missing_shared_index ]]; then
    cat "$work/tracked" >&2
    exit 1
  fi
  shared_index=${BASH_REMATCH[1]}
  if [ ! -f "$git_dir/$shared_index" ] || [ -L "$git_dir/$shared_index" ]; then
    echo "error: expected a regular shared index at $git_dir/$shared_index." >&2
    exit 1
  fi
  COPYFILE_DISABLE=1 tar -rf "$work/index.tar" --no-xattrs --no-recursion -C "$git_dir" "$shared_index"
  list_tracked_files || {
    status=$?
    if [ "$status" -eq 42 ]; then cat "$work/tracked" >&2; fi
    exit "$status"
  }
}

while IFS= read -r -d '' path; do
  case "/$path/" in
    */.*/*|*/node_modules/*|*/runtime-images.json/*|*.pem/*|*.key/*) continue ;;
  esac
  case "$path" in
    apps/evals/src/preparation/docker/pods/helper/go.mod|\
      apps/evals/src/preparation/docker/pods/helper/main.go|\
      apps/evals/src/preparation/docker/pods/helper/main_test.go) ;;
    apps/evals/src/preparation/docker/pods/helper/*) continue ;;
    apps/evals/src/preparation/docker/build/rootless-seccomp.json|\
      apps/evals/src/preparation/interfaces/mcp-readiness/package.json) ;;
    apps/evals/src/*.ts|apps/evals/src/*.py|apps/evals/src/*.md|apps/evals/src/*.svg|\
      apps/evals/src/*.css|apps/evals/src/*.html|apps/evals/src/*Dockerfile) ;;
    apps/api/src/*.ts|apps/api/src/evals/executions/controller/preparation/registry.py|\
      packages/*/src/*.ts) ;;
    apps/evals/src/*|apps/api/src/*|packages/*/src/*) continue ;;
  esac
  if [ -n "$runtime_images" ] && [ "$path" -ef "$runtime_images" ]; then
    continue
  fi
  parent=$checkout
  case "$path" in */*) parent="$checkout/${path%/*}" ;; esac
  # A tracked path can be replaced locally with a symlink, including its parent.
  if [ -f "$path" ] && [ ! -L "$path" ] &&
     [ "$(cd -- "$parent" && pwd -P)" = "$parent" ]; then
    printf '%s\0' "$path"
  fi
done < "$work/tracked" > "$work/inputs"

args=(buildx build --file "$dockerfile" --target "$target")
if [ "$target" != runtime-tool ]; then
  args+=(--output "type=tar,dest=-")
fi
if [ -n "$runtime_images" ]; then
  # BuildKit does not use a secret's contents to invalidate the cache.
  args+=(--build-arg WITH_RUNTIME_IMAGES=1
         --secret "id=runtime-images,src=$runtime_images" --no-cache-filter controller-build)
fi
if [ "$target" = runtime-tool ]; then
  COPYFILE_DISABLE=1 tar -cf - --no-xattrs --no-recursion --null -T "$work/inputs" |
    docker "${args[@]}" --platform "$platform" --load --iidfile "$work/export/runtime-tool.iid" "$@" -
  [[ $(< "$work/export/runtime-tool.iid") =~ ^sha256:[a-f0-9]{64}$ ]]
else
  COPYFILE_DISABLE=1 tar -cf - --no-xattrs --no-recursion --null -T "$work/inputs" |
    docker "${args[@]}" - |
    tar -xopf - -C "$work/export"
  for artifact in "${artifacts[@]}"; do
    test -d "$work/export/$artifact"
  done
fi
# Both paths share a filesystem, so one rename publishes the entire group.
if [ -e "$output" ] || [ -L "$output" ]; then
  echo "error: artifact directory already exists: $output" >&2
  exit 1
fi
mv -- "$work/export" "$output"
