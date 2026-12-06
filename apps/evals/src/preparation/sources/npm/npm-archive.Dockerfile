ARG BASE_IMAGE
FROM ${BASE_IMAGE}

ARG COMMAND
ARG RECORD_CLI

USER root

COPY candidate.tgz /tmp/candidate.tgz

# Some CLIs download their executable during postinstall. This build has no runtime credentials.
RUN npm install --global --foreground-scripts --no-audit --no-fund /tmp/candidate.tgz \
    && command -v "$COMMAND" \
    && printf 'export PATH="%s:$PATH"\n' "$PATH" > /etc/profile.d/malm-candidate-path.sh \
    && if [ "$RECORD_CLI" = 1 ]; then \
         candidate="$(command -v "$COMMAND")"; \
         mv "$candidate" "$(dirname "$candidate")/.malm-real-$COMMAND" \
         && cp /opt/malm-cli-recorder.mjs "$candidate" \
         && chmod 755 "$candidate"; \
       fi \
    && rm -rf /root/.npm /tmp/candidate.tgz

USER malm
WORKDIR /workspace
