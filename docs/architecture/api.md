# API

The API (`apps/api`) is a Fastify 5 server. It validates input with Zod and
reads and writes Postgres through Drizzle. Entry: `src/main.ts`, which parses
the environment with `src/config.schema.ts` and calls `buildServers()` in
`src/server.ts`.

## Listeners

| Listener | Default | Serves |
| --- | --- | --- |
| Public | `127.0.0.1:3100` (`API_HOST`, `API_PORT`) | Every product route. |
| Private | port 3101 (`API_PRIVATE_HOST`, `API_PRIVATE_PORT`) | `/health/live`, `/health/ready`, `/metrics`. |

Every route must declare `config.access`: `public`, `organization`,
`organization_admin`, `internal`, `built_in_auth`, `browser_session`,
`html_page`, `oauth_callback` or `identity`. Startup fails if a route's access
does not fit its listener or path. For example, `public` routes must be `GET` or
`HEAD` under `/v1/public/`.

## Routes

- **Auth** (`src/auth`): `/api/auth/*` (Better Auth), the sign-in, device,
  members, invitation and password pages, `/v1/me` and
  `/v1/orgs/:orgId/api-keys`.
- **Connections** (`src/connections`): `/v1/orgs/:orgId/connections` and the
  OAuth callback. See [Connections](customer-connections.md).
- **Evaluations** (`src/evals`): evaluations, input uploads, executions, trial
  and attempt history, saved actions, results and reports, analyses,
  publications and the model list and usage.
- **Operations** (`src/operations`): readiness and dependency metrics behind
  the private listener.

## Starting an execution

`POST /v1/orgs/:orgId/executions` calls `submitExecution`
(`apps/api/src/evals/executions/submission.ts`). It verifies the
uploaded input manifest, locks the evaluation row, replays a repeated
`request_id`, checks that pinned connections are ready, and inserts the
execution (status `queued`) and its request. It returns 202. The controller
picks the work up by polling Postgres. See [Evaluation](evaluation.md).

## Errors and limits

Errors use one shape from `packages/contracts/src/platform/api-errors.schema.ts`:

```json
{ "error": { "code": "…", "message": "…", "retryable": false, "request_id": "…", "hint": "…" } }
```

Validation errors return 400. Unknown errors return 503 and never leak internal
messages. `retryable` is true only for a `GET` or `HEAD` that got 429 or 503.

The JSON body limit is 1 MiB (64 KiB on `/api/auth/*`). Large files go through
the upload routes, not JSON bodies. See [Storage](storage.md).
