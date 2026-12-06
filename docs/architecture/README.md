# Architecture

This folder explains how the Malm codebase fits together, for contributors.
Malm Cloud runs this same code; its operations live in a private repo.

Topic pages:

- [Evaluation](evaluation.md): `eval.json`, the execution lifecycle, grades and reviews.
- [API](api.md): listeners, routes, access levels and errors.
- [Database](database.md): tables, organization ownership and migrations.
- [Storage](storage.md): object storage, key layout and publication.
- [Connections](customer-connections.md): stored customer connections and how trials use them.
- [Observability](observability.md): logs, metrics and traces.
- [Infrastructure](infrastructure.md): the Helm chart, images and `malm server up`.

## Components and request flow

```mermaid
flowchart LR
    CLI["malm CLI<br/>apps/cli"] -->|HTTPS + bearer token| API["API<br/>apps/api"]
    API --> PG[(Postgres)]
    Controller["Execution controller<br/>apps/api/src/evals/executions/controller"] -->|polls and claims work| PG
    Controller -->|child pod| Child["Trial runner<br/>apps/evals"]
    Child -->|trial pod| Trial["Agent + interface"]
    Trial -->|model calls| Gateway["Model gateway"]
    Gateway --> Redis[(Redis)]
    Controller -->|evidence, reports| S3[(Object storage)]
    API --> S3
```

1. **CLI** (`apps/cli`, binary `malm`). Reads `eval.json`, uploads inputs and
   calls the API with `@malm/http-client`. `malm eval execute` starts an
   execution; `malm execution watch|results` follow it.
2. **API** (`apps/api`). A Fastify server. `POST /v1/orgs/:orgId/executions`
   validates the request and writes the `executions` and `execution_requests`
   rows, then returns 202. It does not call the controller.
3. **Execution controller** (`apps/api/src/evals/executions/controller`). A
   long-lived process that polls Postgres and claims work with leases:
   preparations, trial attempts, saved actions (grade, review, rerun),
   reports and analyses.
4. **Trials** (`apps/evals`). For each attempt the controller starts a child
   pod that runs `apps/evals`. The child uses Harbor to create the trial pod,
   where the agent works on the scenario against the interface. The
   controller then captures the evidence to object storage and records the
   outcome in Postgres. The CLI reads results back through the API.

The same API image also runs the model gateway (`apps/api/src/evals/model-gateway`),
the report publisher (`apps/api/src/evals/publication/runtime`) and database
migrations.

## Packages

| Package | Owns |
| --- | --- |
| `contracts` | Shared Zod schemas: IDs, API errors, API keys, connections, object-store keys, telemetry. |
| `eval-contracts` | The `eval.json` schema and execution, trial, grade and verdict records. |
| `http-client` | Hardened HTTP client and the public-destination guard against private IPs. |
| `object-storage` | S3 client with checked, write-once uploads and capped reads. |
| `os-compat` | Windows, shell and npm command helpers. |

## Deployment

The Helm chart in `charts/malm` installs the whole stack: the API, model
gateway, report publisher, controller, Postgres, Redis, S3-compatible object
storage (SeaweedFS) and the isolated trial and preparation namespaces. Each
data store can be swapped for an external one through `external.*` values.

`malm server up` runs the same chart on your machine. It needs only Docker:
it starts a k3d cluster, builds the images, installs the chart and creates the
first admin. See [Infrastructure](infrastructure.md).

## Data stores

- **Postgres**: all product state, in the `malm` and `auth` schemas. Every
  tenant row carries `org_id` and is protected by row-level security. See
  [Database](database.md).
- **Redis**: used only by the model gateway, for budgets and limits.
- **Object storage**: uploaded inputs, trial evidence, reports and analyses in
  a private bucket; published reports in a separate public bucket. See
  [Storage](storage.md).

## Auth and trust boundaries

Auth is built in (`apps/api/src/auth/built-in`, on Better Auth). Sign-in is
email and password, invite-only, with optional GitHub and Google. `malm login`
uses the OAuth device grant; scripts use organization API keys. Every request
re-reads the caller's membership.

Each process uses its own Postgres role (`malm_api`, `malm_controller`,
`malm_gateway`, `malm_auth`). The controller holds the database, object-storage
and Kubernetes credentials it needs to run trials.

Trial pods hold none of those. A trial pod gets:

- no service account token, database URL, object-storage keys or cloud-management credentials;
- a non-root, read-only, capability-free container;
- a default-deny network, opened only to DNS, the model gateway and the
  interface's allowed endpoints;
- a short-lived model-gateway grant instead of a model provider key;
- only the connection values the evaluation names, sent only to that
  connection's allowed origins.
