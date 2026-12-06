# syntax=mirror.gcr.io/docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Build context: the sealed apps/evals artifact only.
FROM docker.io/library/node:22.23.5-alpine3.23@sha256:6868d4695b947ee120bffaa463fecd68cde370d7bfec92955e7c8ac576b4f475 AS node
FROM moby/buildkit:v0.34.2-rootless@sha256:c8252268760e1baba80780d63d738ef9f260fb7c7c0973c78494cb9ddd99eda1

USER 0:0
RUN apk add --no-cache coreutils libstdc++ python3
COPY --from=node /usr/local/bin/node /usr/local/bin/node

WORKDIR /opt/malm/eval
COPY package.json package-lock.json build-manifest.json build-manifest.sha256 ./
COPY dist/ dist/
COPY helper/ helper/
RUN python3 - <<'PY'
import hashlib
import json
from pathlib import Path

manifest = Path("build-manifest.json").read_bytes()
assert hashlib.sha256(manifest).hexdigest() == Path("build-manifest.sha256").read_text().strip()
for name, expected in json.loads(manifest)["files"].items():
    path = Path(name)
    assert not path.is_absolute() and ".." not in path.parts and not path.is_symlink()
    assert path.stat().st_size == expected["bytes"]
    with path.open("rb") as body:
        assert hashlib.file_digest(body, "sha256").hexdigest() == expected["sha256"]
PY
RUN --mount=from=node,source=/usr/local/lib/node_modules/npm,target=/tmp/npm \
    node /tmp/npm/bin/npm-cli.js ci --omit=dev --ignore-scripts --no-audit --no-fund --cache /tmp/npm-cache \
    && rm -rf /tmp/npm-cache \
    && chmod -R a+rX,a-w /opt/malm/eval

# The prep Pod supplies the command and owns this Pod's BuildKit lifecycle.
USER 1000:1000
