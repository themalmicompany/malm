# Appended to the shared runtime base and the reviewer's agent CLI stage.
FROM mirror.gcr.io/library/python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS python
RUN pip install --no-cache-dir harbor-rewardkit==0.2.3

FROM runtime-base
# One Python layer every reviewer shares, plus the shared libraries it links against.
COPY --link --from=python /usr/local/ /usr/local/
RUN apt-get update \
    && apt-get install -y --no-install-recommends libncursesw6 libnsl2 libreadline8 libsqlite3-0 libtirpc3 \
    && rm -rf /var/lib/apt/lists/*
# The reviewer's agent CLI layer.
WORKDIR /review
COPY review-adapter.py model-proxy.py opencode_backend.py /opt/malm/
ARG PACKAGE
RUN case "$PACKAGE" in \
        opencode-ai@*) \
            mkdir -p /opt/malm/reviewer-tools \
            && printf '%s\n' \
                '{"private":true,' \
                "\"dependencies\":{\"zod\":\"4.6.7\",\"@opencode-ai/plugin\":\"${PACKAGE#*@}\"}," \
                '"overrides":{"@opencode-ai/plugin":{"zod":"$zod"}}}' \
                > /opt/malm/reviewer-tools/package.json \
            && (cd /opt/malm/reviewer-tools && npm install --no-audit --no-fund) \
            && rm -rf /root/.npm \
            ;; \
    esac
ENV HOME=/review/home REWARDKIT_LOG_DIR=/review/logs LITELLM_LOCAL_MODEL_COST_MAP=True LANG=C.UTF-8
