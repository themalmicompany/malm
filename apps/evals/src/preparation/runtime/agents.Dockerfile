FROM mirror.gcr.io/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

COPY mcp-readiness-check/ /opt/malm/mcp-readiness-check/
COPY cli-recorder.mjs /opt/malm-cli-recorder.mjs

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git ripgrep tini=0.19.0-1+b3 \
    && rm -rf /var/lib/apt/lists/* \
    && test "$(id -u node):$(id -g node)" = "1000:1000" \
    && usermod --login malm --home /home/malm --move-home node \
    && groupmod --new-name malm node \
    && mkdir -p /workspace/outputs \
    && chown -R malm:malm /workspace \
    && mkdir -p /logs/agent \
    && chown malm:malm /logs/agent

RUN cd /opt/malm/mcp-readiness-check \
    && npm install --ignore-scripts --no-audit --no-fund --loglevel=http \
    && rm -rf /root/.npm

# Selected agent installation steps and final user are appended during preparation.
