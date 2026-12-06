# Evals API adapters

This folder holds the eval HTTP routes, the trusted background processes, and the eval business
rules: typed database tables (`database/`), queues, model admission, evidence and publication.
Shared request and response schemas live in
[`@malm/eval-contracts`](../../../../packages/eval-contracts/). Trial execution stays in
[`apps/evals/`](../../../evals/), which never imports this code.

- `definitions/`, `inputs/`, `executions/`, `results/`, `publication/`, `analysis/`: HTTP
  adapters for each feature.
- `execution-workers/`: the private worker service for the model gateway, health, metrics and
  enrollment.
- `model-gateway/runtime/`: gateway configuration and startup.

Authentication, tenant transactions, storage, secrets and telemetry are shared across the API.
Routes delegate to them and keep the restricted database roles, limits, cancellation and
recovery rules. New public routes use `/v1/orgs/:orgId/...` with plural resource
names (`evaluations`, `executions`, `publications`, `analyses`).

Run the tests with `pnpm test apps/api/src/evals`.

## Pinned model price catalog

`model-gateway/prices.snapshot.ts` pins the MIT-licensed LiteLLM
[price catalog](https://github.com/BerriAI/litellm) and its source commit, so a server without
GitHub access can still price model calls. The snapshot fills an empty price table. With
`MODEL_PRICE_SYNC=off` it also adds bundled models that have no price yet and never changes an
existing price.

Regenerate it after upgrading the pinned catalog, or pass a commit SHA to pin a revision:

```sh
pnpm build
pnpm --filter @malm/api exec tsx src/evals/model-gateway/generate-price-snapshot.ts [revision]
```
