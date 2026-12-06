# 4. Build in public, deploy from private

**Status:** accepted, December 2026. This rewrites the November 2026 decision
that kept the deploy tooling public. The move is in progress; after launch,
Malm Cloud installs from the public chart.

## Context

Malm is developed in the open, but Malm Cloud's production details (hosts,
networks, secrets and deploy credentials) must not be public. The public
repository's CI also must not reach production, because forks and outside pull
requests run in it.

The first version of this decision kept the deploy tooling public and kept only
the deploy pipeline's configuration and credentials private. That split forced
every cloud-only change to work in the public tree or be hidden again by the
export, and it left the private repository reading build and deploy steps from
the public one. Public CI also carried a self-hosted runner and deploy workflows
that only Malm Cloud uses.

## Decision

- The public repository holds the product and the Helm chart (`charts/malm`).
- The private operations repository (`malm-ops`) holds everything specific to
  Malm Cloud: host setup, values and credentials, and the tooling that runs it —
  Ansible, the Compose files, the deploy pipeline, the runner, the control and
  trial Kubernetes helpers, the rescale record and the local helpers the deploy
  uses.
- The private repository builds the product from a public Malm commit SHA. A
  merge in the public repository only names its commit.
- After launch, Malm Cloud installs from the public chart, with its platform
  values supplied privately.

## Consequences

- The public repository has no deploy workflow and no self-hosted `craci`
  runner. A fork cannot reach a cloud host.
- The public tree shows the product, not how Malm Cloud is operated. Malm
  Cloud's hosts, addresses, accounts and provider choices are no longer
  described there.
- The export-public exclusion list shrinks: private cloud paths leave the source
  tree instead of being hidden at export.
- Anything the chart needs stays public: the API source and migrations, the
  packages it builds from and the values its schema accepts. A cloud-only need
  cannot move a file the chart reads into the private repository.
- Self-hosting is unchanged: the chart and its guide stay public.
