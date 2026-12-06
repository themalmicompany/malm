#!/usr/bin/env bash
# Build the Claude plan fixtures as static Linux executables with the pinned
# Go image. The generated binaries are ignored; run this before `malm eval setup`.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

case "$(uname -m)" in
  arm64 | aarch64) platform=linux/arm64 ;;
  x86_64 | amd64) platform=linux/amd64 ;;
  *)
    echo "Unsupported host architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

image='mirror.gcr.io/library/golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34'

docker run --rm --network none --platform "$platform" --user "$(id -u):$(id -g)" \
  -v "$root:/src" -w /src "$image" sh -ec '
    build_fixture() {
      fixture="$1/fixture"
      binary="$fixture/malm-local-fixture"
      gcc -static -Os -s -ffile-prefix-map=/src=. -Wl,--build-id=none \
        -o "$binary" "$fixture/main.c"
      test "$(wc -c < "$binary")" -le 1048576
      test "$("$binary" --version)" = 1.0.0
      test "$("$binary")" = "$2"
    }
    build_fixture claude-pass ok
    build_fixture claude-fail FAILED
  '

echo "Built claude-pass and claude-fail malm-local-fixture for $platform."
