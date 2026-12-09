# shellcheck shell=bash
# Sourced by build-server-images.sh. Needs a `skopeo` command or function.
# Runtime image layers are downloaded as-is, so an uncompressed layer (`tar`
# instead of `tar+gzip`) is several times larger on the wire (#122).

# layer_offenders MANIFEST_JSON: prints "<mediaType> <digest>" for every layer
# whose media type is neither gzip nor zstd.
layer_offenders() {
  jq -r '.layers[]? | select(.mediaType | test("(\\+gzip|\\+zstd|\\.gzip)$") | not) | "\(.mediaType) \(.digest)"' <<< "$1"
}

# require_compressed_layers REF [skopeo flags...]: exit 1 if any layer of REF
# (an image manifest, or an index of them) is uncompressed.
require_compressed_layers() {
  local ref=$1 raw child offenders=''
  shift
  raw=$(skopeo inspect --raw "$@" "$ref")
  if jq -e '.manifests' <<< "$raw" >/dev/null; then
    # Skip attestation manifests: their platform is unknown/unknown.
    while read -r child; do
      offenders+=$(layer_offenders "$(skopeo inspect --raw "$@" "${ref%@*}@$child")")
    done < <(jq -r '.manifests[] | select(.platform.os != "unknown") | .digest' <<< "$raw")
  else
    offenders=$(layer_offenders "$raw")
  fi
  [ -z "$offenders" ] || {
    echo "error: LAYER_UNCOMPRESSED: $ref has uncompressed layers: $offenders. Build with Docker's containerd image store, which keeps layers gzipped." >&2
    exit 1
  }
}
