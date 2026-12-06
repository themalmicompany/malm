ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root

# The candidate is an already-built Linux executable. Do not install a language
# toolchain or compile it. Reject names that would replace a runtime/agent command.
ARG COMMAND
RUN if command -v "$COMMAND" >/dev/null 2>&1; then echo "Candidate command already exists in the runtime; choose a distinct interface command." >&2; exit 1; fi
COPY --chmod=0555 candidate.bin /opt/malm/candidate-bin/${COMMAND}
ENV PATH="/opt/malm/candidate-bin:${PATH}"

# Trials and readiness inspection use the same non-root user.
USER malm
