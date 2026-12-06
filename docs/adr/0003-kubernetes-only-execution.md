# 3. Run every evaluation on Kubernetes

**Status:** accepted, November 2026

## Context

Malm had two orchestrators. One ran evaluations locally with Docker and files on
disk. The other, the cloud controller, ran them with Postgres, object storage,
leases and recovery. Fixes had to land twice, and some bugs existed in only one
path. Production also installed through host scripts and Compose files, separate
from the cluster manifests.

## Decision

- Every evaluation runs through the controller on Kubernetes.
- The CLI always talks to a Malm server. The separate local orchestrator is retired.
- One Helm chart installs Malm everywhere: a local k3d cluster created by
  `malm server up` on macOS or Linux, an existing cluster, and Malm Cloud. Each
  install supplies its own values.

## Consequences

- There is one lifecycle to test and fix: leases, capture, recovery and cleanup.
- Running locally needs Docker, plus a small cluster that `malm server up` creates
  and removes.
- Trial pods keep the same isolation everywhere: no database, storage, Kubernetes
  or cloud-management credentials, plus a network policy and resource limits.
- Configuration comes only from chart values or the environment. There are no
  hard-coded hosts, buckets or organization IDs.
