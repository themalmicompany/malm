FROM runtime-base

COPY mcp-readiness-check/ /opt/malm/mcp-readiness-check/
COPY cli-recorder.mjs /opt/malm-cli-recorder.mjs

RUN cd /opt/malm/mcp-readiness-check \
    && npm install --ignore-scripts --no-audit --no-fund --loglevel=http \
    && rm -rf /root/.npm

# Selected agent CLI layers and final user are appended during preparation.
