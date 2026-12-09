# syntax=mirror.gcr.io/docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# The Kubernetes trial controller image. Build it from the repository root
# through apps/api/scripts/build-controller-image.sh, which writes the two
# artifacts this file consumes:
#   .local/controller-artifact  (apps/api build: controller dist + locked deps)
#   .local/eval-artifact        (apps/evals build: runtime dist + locked deps)
#
# The controller runs as uid 0 and child processes use the unprivileged
# malm-runtime user. No credentials, kubeconfigs, .env files or registry
# authentication belong in this image; the smoke test checks for them.
FROM mirror.gcr.io/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS node
FROM mirror.gcr.io/library/python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm

ENV MALM_HOME=/opt/malm \
    HOME=/tmp \
    PYTHONDONTWRITEBYTECODE=1

# tini is pinned as in the compute runtime image and util-linux supplies the
# exclusive flock the controller refuses to start without. curl only downloads
# kubectl below and is removed before the image is sealed.
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini=0.19.0-1+b3 util-linux curl \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 2000 malm-runtime \
    && useradd --uid 2000 --gid 2000 --no-create-home --home-dir /nonexistent \
        --shell /usr/sbin/nologin malm-runtime

# Evaluation runtime: the controller verifies this inventory is root-owned and
# has no write bit at all (see verifyControllerRuntime in
# apps/api/src/evals/executions/controller/release.ts).
WORKDIR /opt/malm/eval
COPY --chmod=a+rX,a-w .local/eval-artifact/package.json .local/eval-artifact/package-lock.json ./
RUN node /usr/local/lib/node_modules/npm/bin/npm-cli.js ci \
        --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm -rf /tmp/.npm \
    && chmod -R a+rX,a-w node_modules
COPY --chmod=a+rX,a-w .local/eval-artifact/dist ./dist/
# The sealed manifest lists the static run helper's Go sources, so they ship
# beside the runtime exactly as the compute image keeps them.
COPY --chmod=a+rX,a-w .local/eval-artifact/helper ./helper/
COPY --chmod=a+rX,a-w .local/eval-artifact/build-manifest.json .local/eval-artifact/build-manifest.sha256 ./
RUN printf '%s  build-manifest.json\n' "$(cat build-manifest.sha256)" | sha256sum -c -

# Controller bundle and its production dependencies.
WORKDIR /opt/malm/controller
COPY --chmod=a+rX,go-w .local/controller-artifact/package.json .local/controller-artifact/package-lock.json ./
RUN node /usr/local/lib/node_modules/npm/bin/npm-cli.js ci \
        --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm -rf /tmp/.npm /usr/local/lib/node_modules/npm \
    && chmod -R a+rX,go-w node_modules
COPY --chmod=a+rX,go-w .local/controller-artifact/dist ./dist/

RUN python -m venv /opt/malm/runtime/harbor-0.22.0/.venv \
    && /opt/malm/runtime/harbor-0.22.0/.venv/bin/pip install --no-cache-dir \
        harbor==0.22.0 kubernetes==37.0.1 \
    && chmod -R a+rX,go-w /opt/malm/runtime

# kubectl 1.36 is within one minor version of the production k3s server
# (v1.37.3) and the k3d default (v1.35.x), as the Kubernetes skew policy allows.
# The published checksum is pinned for each architecture.
ARG TARGETARCH
ARG KUBECTL_VERSION=v1.36.7
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) sha=b08f96b43904747897fe569b3c51056b00ddfc67847f6db1bf9fe0c9583a2d26 ;; \
      arm64) sha=4e83edb4cc75beae9dc7cfb42be71899d5397a7b6a2384fbe1ae163d4f544aaf ;; \
      *) echo "Unsupported TARGETARCH=${TARGETARCH}; expected amd64 or arm64." >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/kubectl \
        "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl"; \
    echo "${sha}  /tmp/kubectl" | sha256sum -c -; \
    install -m 0755 /tmp/kubectl /usr/local/bin/kubectl; \
    rm -f /tmp/kubectl; \
    apt-get purge -y --auto-remove curl; \
    rm -rf /var/lib/apt/lists/*

# Files are root-owned with their final modes where they are created, so no
# recursive chown/chmod copies the Python environment or node_modules into a
# second layer. The directories below hold only metadata changes.
RUN chmod a-w /opt/malm/eval

ENV CONTROLLER_PYTHON=/opt/malm/runtime/harbor-0.22.0/.venv/bin/python \
    CONTROLLER_KUBECTL=/usr/local/bin/kubectl \
    CONTROLLER_RUNTIME_DIRECTORY=/opt/malm/eval \
    CONTROLLER_STATE_DIRECTORY=/var/lib/malm-controller

USER 0:2000
WORKDIR /opt/malm/controller
ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
# main.ts refuses to start without an exclusive flock on <state>/controller.lock.
# Runs as uid 0 with group malm-runtime (2000) under umask 027 and the lock;
# FOUND-274 supplies the state mount and can override CONTROLLER_STATE_DIRECTORY.
CMD ["/bin/sh", "-c", "umask 027 && exec /usr/bin/flock --exclusive --nonblock --no-fork \"$CONTROLLER_STATE_DIRECTORY/controller.lock\" /usr/local/bin/node /opt/malm/controller/dist/evals/executions/controller/main.js"]
