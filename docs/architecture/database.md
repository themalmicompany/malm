# Database

Postgres holds all product state. `apps/api/src/database/connection.ts` owns the `pg` pool,
Drizzle setup and session settings. Tables are declared in
`apps/api/src/evals/database/tables/`, in two Postgres schemas: `malm`
for product data and `auth` for Better Auth.

## Tables

| Area | Tables |
| --- | --- |
| Organizations and auth | `malm.organizations`; `auth.user`, `session`, `account`, `organization`, `member`, `invitation`, `device_code`, `cli_token`, `apikey`, `rate_limit` and others |
| Evaluations | `evaluations`, `uploads`, `publications` |
| Executions | `executions`, `execution_requests`, `execution_states` |
| Trials | `attempts`, keyed by `(execution_id, trial_id, attempt)`; there is no separate trials table |
| Grades, reviews, reports | `trial_actions`, `analyses`, `report_timings` |
| Models | `model_grants`, `model_calls`, `model_prices`, `model_price_syncs` |
| Secrets | `secrets` |
| Sandboxes | `sandbox_selections` |

## Organization ownership

Every tenant table has `org_id`, and foreign keys use `(org_id, id)` pairs.
Row-level security is enabled and forced, with policies that compare `org_id`
to the session setting `malm.org_id`. The API refuses to start if a `malm`
table other than the price tables lacks forced row-level security.

`inOrganization` sets `malm.org_id` and locks the organization row (`FOR SHARE`
to read, `FOR NO KEY UPDATE` to write), so membership changes and writes do not
race. Controller transactions hold the organization row `FOR SHARE`: suspension
still waits for them, but executions of one organization never wait for each
other on that row. They serialize on their own execution and attempt rows.

## Roles and writers

Each process connects with its own role (`next/roles.ts`):

| Role | Writes |
| --- | --- |
| `malm_api` | evaluations, uploads, publications, secrets, sandbox selections, executions and requests |
| `malm_controller` | execution states, attempts, trial actions, analyses, model grants |
| `malm_gateway` | model calls |
| `malm_auth` | the `auth` schema |
| `malm_operator` | organizations; reads executions and publications |

The controller claims work with `FOR UPDATE SKIP LOCKED` and leases
(`attempts.lease_expires_at`, `controller_epoch`), so several controllers can
share one database. `one_live_attempt` allows only one live attempt per trial.

## Sandbox records

Trial and reviewer sandboxes are stored opaquely, so a new sandbox kind needs
no column changes:

| Record | Shape | Stored in |
| --- | --- | --- |
| Launch intent | `{kind, name, labels, created_at, spec}` | `attempts.launch_intent`, reviewer `intent` |
| Sandbox | `{kind, id, labels, detail}` | `attempts.sandbox`, reviewer `identity` |
| Proof | `{kind, observed_at, detail}` | `attempts.capture` stop and release proofs, `attempts.failure`, reviewer `stop_proof` and `release_proof`, `execution_states.result_head.stop_proof` |

Reviewer records live in `trial_actions.reviewer` and `analyses.reviewer`.
Generic code reads only `kind`, `id`, `labels` and `observed_at`. Only the
kind's adapter (`apps/api/src/evals/executions/controller/sandbox/`) reads
`spec`, `detail` or a proof's contents. It validates them and rejects a
malformed or foreign record with `SANDBOX_RECORD_INVALID`, keeping the
sandbox and its workspace. For Kubernetes, `id` is the pod UID and `detail`
holds the namespace, pod name, and the disk, volume and node it is bound to.

Which kind a sandbox is comes from one setting per organization.
`malm.sandbox_selections` holds at most one row per organization: `provider`
(`kubernetes` or a Harbor provider name) and `secret_id`, the `sandbox` secret
with the provider's API key, referencing `secrets (org_id, id)`. No row means
`kubernetes`. `readSandboxSelection` in `apps/api/src/sandboxes/service.ts` is
the one reader for the controller; the API checks the provider name and the
secret's use on write.

## Migrations

Migrations are SQL files in `apps/api/migrations-next/`, listed in
`meta/_journal.json`. `pnpm --filter @malm/api db:migrate` runs
`src/database/migrate.ts` with `MIGRATION_DATABASE_URL`. It takes an advisory
lock, records a SHA-256 per file in `public.malm_migrations`, and refuses
changed or unlisted files. The Helm chart runs it as a pre-upgrade Job.

To add one, change the tables, run
`drizzle-kit generate --config drizzle.next.config.ts` in `apps/api`, and commit
the SQL file with its journal entry. Never edit an applied migration.
