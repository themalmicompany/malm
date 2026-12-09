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
# The controller runs on the compute image: both carry the same evaluation
# runtime (/opt/malm/eval, Node, the Harbor Python environment, tini), so this
# file adds only the controller bundle, its user, flock and kubectl.
ARG COMPUTE_IMAGE
FROM mirror.gcr.io/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS controller-deps
WORKDIR /opt/malm/controller
COPY .local/controller-artifact/package.json .local/controller-artifact/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm -rf /tmp/.npm \
    && chmod -R a+rX,go-w node_modules

FROM ${COMPUTE_IMAGE}
USER 0
ENV HOME=/tmp

# util-linux supplies the exclusive flock the controller refuses to start
# without. curl only downloads kubectl below and is removed before the image
# is sealed.
RUN apt-get update \
    && apt-get install -y --no-install-recommends util-linux curl \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 2000 malm-runtime \
    && useradd --uid 2000 --gid 2000 --no-create-home --home-dir /nonexistent \
        --shell /usr/sbin/nologin malm-runtime

# Controller bundle and its production dependencies.
WORKDIR /opt/malm/controller
COPY --from=controller-deps /opt/malm/controller/node_modules ./node_modules/
COPY --chmod=a+rX,go-w .local/controller-artifact/package.json .local/controller-artifact/package-lock.json ./
COPY --chmod=a+rX,go-w .local/controller-artifact/dist ./dist/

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
