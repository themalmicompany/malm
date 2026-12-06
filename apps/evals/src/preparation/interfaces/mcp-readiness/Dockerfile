FROM mirror.gcr.io/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

COPY mcp-readiness-check/ /opt/malm/mcp-readiness-check/

RUN cd /opt/malm/mcp-readiness-check && npm install --ignore-scripts --no-audit --no-fund

RUN test "$(id -u node):$(id -g node)" = "1000:1000" \
    && usermod --login malm --home /home/malm --move-home node \
    && groupmod --new-name malm node

USER malm
WORKDIR /opt/malm/mcp-readiness-check
