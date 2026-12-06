ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
ARG COMMAND

# Keep the original executable and its recorder in one copy/snapshot.
COPY --chmod=0555 native-bin/ /opt/malm/candidate-bin/
RUN if command -v "$COMMAND" >/dev/null 2>&1; then echo "Candidate command already exists in the runtime; choose a distinct interface command." >&2; exit 1; fi \
    && mkdir -p /logs/agent && chown malm:malm /logs/agent \
    && printf 'export PATH="/opt/malm/candidate-bin:%s:$PATH"\n' "$PATH" > /etc/profile.d/malm-candidate-path.sh
ENV PATH="/opt/malm/candidate-bin:${PATH}"
USER malm
