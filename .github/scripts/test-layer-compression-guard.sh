#!/usr/bin/env bash
# Self-check for layer-compression-guard.sh with a fake skopeo. Run: .github/scripts/test-layer-compression-guard.sh
set -euo pipefail
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
# shellcheck source=layer-compression-guard.sh
source "$here/layer-compression-guard.sh"

# run_guard LAYER_MEDIA_TYPE [index]: prints "<exit> <stderr>" of the guard.
run_guard() {
  (
    skopeo() {
      case "$*" in
        *@sha256:child*) printf '{"layers":[{"mediaType":"%s","digest":"sha256:l"}]}' "$LAYER" ;;
        *) printf '{"manifests":[{"digest":"sha256:child","platform":{"os":"linux"}},{"digest":"sha256:att","platform":{"os":"unknown"}}]}' ;;
      esac
    }
    [ "${2:-}" = index ] || skopeo() { printf '{"layers":[{"mediaType":"%s","digest":"sha256:l"}]}' "$LAYER"; }
    LAYER=$1 require_compressed_layers docker://registry.test/image@sha256:abc
  ) 2>&1 && echo "exit 0" || echo "exit $?"
}
expect() { # name expected-substring output
  [[ $3 == *"$2"* ]] || { printf 'FAIL %s: want %q in %q\n' "$1" "$2" "$3" >&2; exit 1; }
  printf 'ok: %s\n' "$1"
}
expect 'uncompressed OCI layer fails' 'LAYER_UNCOMPRESSED' "$(run_guard application/vnd.oci.image.layer.v1.tar)"
expect 'uncompressed layer exits 1' 'exit 1' "$(run_guard application/vnd.oci.image.layer.v1.tar)"
expect 'uncompressed Docker layer fails' 'exit 1' "$(run_guard application/vnd.docker.image.rootfs.diff.tar)"
expect 'uncompressed layer inside an index fails' 'exit 1' "$(run_guard application/vnd.oci.image.layer.v1.tar index)"
expect 'gzip layer passes' 'exit 0' "$(run_guard application/vnd.oci.image.layer.v1.tar+gzip)"
expect 'Docker gzip layer passes' 'exit 0' "$(run_guard application/vnd.docker.image.rootfs.diff.tar.gzip)"
expect 'zstd layer passes' 'exit 0' "$(run_guard application/vnd.oci.image.layer.v1.tar+zstd index)"
