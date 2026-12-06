# syntax=mirror.gcr.io/docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
FROM mirror.gcr.io/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS workspace
# The pinned slim image has no system CA bundle, so package fetches on a
# TLS-inspecting CI runner (CRACI) fail until the trust store is installed.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global pnpm@11.21.0
WORKDIR /workspace
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm rebuild esbuild

FROM workspace AS api-build
RUN pnpm --filter '@malm/api...' build

FROM scratch AS api
COPY --from=api-build /workspace/.local/api-artifact /api-artifact

FROM workspace AS controller-build
ARG WITH_RUNTIME_IMAGES=0
# The compute runtime verifies the helper inventory as an unprivileged user.
RUN chmod -R a+rX apps/evals/src/preparation/docker/pods/helper
RUN --mount=type=secret,id=runtime-images \
    if [ "$WITH_RUNTIME_IMAGES" = 1 ]; then \
      test -f /run/secrets/runtime-images || exit 1; \
      export MALM_RUNTIME_IMAGES_PATH=/run/secrets/runtime-images; \
    fi; \
    pnpm --filter '@malm/api...' --filter '@malm/eval-execution...' build

FROM scratch AS controller
COPY --from=controller-build /workspace/.local/controller-artifact /controller-artifact
COPY --from=controller-build /workspace/.local/eval-artifact /eval-artifact

FROM docker.io/library/docker:29.9.2-cli@sha256:5e6baf67325a79f64ed3bed6863954d5e05d0f3d4e57cbdb14809346814bbfdb AS runtime-docker
FROM mirror.gcr.io/library/python:3.12-slim-bookworm@sha256:e697c81897302a4c4333bade000d98038fbb21eb064f8ee1fd42d02ebcd9d337 AS runtime-python

FROM workspace AS runtime-tool-build
RUN pnpm --filter '@malm/eval-execution...' --filter '@malm/object-storage...' build

# This transient host tool is independent of every controller and trial image.
FROM runtime-python AS runtime-tool
COPY --from=runtime-tool-build /usr/local/bin/node /usr/local/bin/node
COPY --from=runtime-tool-build --chown=0:0 /workspace /workspace
COPY --from=runtime-docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=runtime-docker /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
WORKDIR /workspace
RUN install -d -m 0700 /output
ENV DOCKER_HOST=unix:///var/run/docker.sock DOCKER_CONFIG=/tmp/malm-docker \
    MALM_EVAL_RUNTIME_DIR=/workspace/.local/eval-artifact/dist/eval-runtime
ENTRYPOINT ["sh", "-eu", "-c", "test \"$(docker info --format '{{.ID}}')\" = \"$1\"; exec node --import tsx infra/images/local-runtime-images.ts /output/bundle", "malm-runtime-tool"]
