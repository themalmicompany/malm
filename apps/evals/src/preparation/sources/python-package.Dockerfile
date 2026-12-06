ARG BASE_IMAGE
FROM ${BASE_IMAGE}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*
ARG PACKAGE
ARG VERSION
ARG COMMAND
RUN python3 -m venv /opt/malm/candidate-python
ENV PATH="/opt/malm/candidate-python/bin:${PATH}"
# Public wheel-only installs avoid executing package source-build scripts.
RUN python -m pip --isolated install --index-url https://pypi.org/simple \
    --only-binary=:all: --no-cache-dir --disable-pip-version-check \
    --report /opt/malm/python-installation.json "${PACKAGE}==${VERSION}"
COPY mcp-readiness-check/ /opt/malm/mcp-readiness-check/
RUN cd /opt/malm/mcp-readiness-check && npm install --ignore-scripts --no-audit --no-fund
USER malm
RUN test -x "/opt/malm/candidate-python/bin/${COMMAND}"
WORKDIR /workspace
