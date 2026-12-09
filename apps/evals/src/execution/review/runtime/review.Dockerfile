FROM mirror.gcr.io/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS node
FROM mirror.gcr.io/library/python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

WORKDIR /review
COPY --from=node /usr/local/ /usr/local/
COPY review-adapter.py model-proxy.py opencode_backend.py /opt/malm/
ARG PACKAGE
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git ripgrep tini \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --user-group malm \
    && pip install --no-cache-dir harbor-rewardkit==0.2.3 \
    && npm install --global --no-audit --no-fund "$PACKAGE" \
    && case "$PACKAGE" in \
        opencode-ai@*) \
            # On amd64 npm installs two platform packages; keep only the one the postinstall linked.
            (cd "$(npm root -g)/opencode-ai" && for package in node_modules/opencode-linux-*; do [ "$package/bin/opencode" -ef bin/opencode.exe ] || rm -rf "$package"; done) \
            && opencode --version \
            && mkdir -p /opt/malm/reviewer-tools \
            && printf '%s\n' \
                '{"private":true,' \
                "\"dependencies\":{\"zod\":\"4.6.7\",\"@opencode-ai/plugin\":\"${PACKAGE#*@}\"}," \
                '"overrides":{"@opencode-ai/plugin":{"zod":"$zod"}}}' \
                > /opt/malm/reviewer-tools/package.json \
            && (cd /opt/malm/reviewer-tools && npm install --no-audit --no-fund) \
            ;; \
    esac \
    && rm -rf /root/.npm
ENV HOME=/review/home REWARDKIT_LOG_DIR=/review/logs LITELLM_LOCAL_MODEL_COST_MAP=True
