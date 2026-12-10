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
| Connections | `connections` |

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
| `malm_api` | evaluations, uploads, publications, connections, executions and requests |
| `malm_controller` | execution states, attempts, trial actions, analyses, model grants |
| `malm_gateway` | model calls and budget fields |
| `malm_auth` | the `auth` schema |
| `malm_operator` | organizations; reads executions and publications |

The controller claims work with `FOR UPDATE SKIP LOCKED` and leases
(`attempts.lease_expires_at`, `controller_epoch`), so several controllers can
share one database. `one_live_attempt` allows only one live attempt per trial.

## Migrations

Migrations are SQL files in `apps/api/migrations-next/`, listed in
`meta/_journal.json`. `pnpm --filter @malm/api db:migrate` runs
`src/database/migrate.ts` with `MIGRATION_DATABASE_URL`. It takes an advisory
lock, records a SHA-256 per file in `public.malm_migrations`, and refuses
changed or unlisted files. The Helm chart runs it as a pre-upgrade Job.

To add one, change the tables, run
`drizzle-kit generate --config drizzle.next.config.ts` in `apps/api`, and commit
the SQL file with its journal entry. Never edit an applied migration.
