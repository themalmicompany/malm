# Database access

[`connection.ts`](connection.ts) owns the PostgreSQL pool and the Drizzle runtime. Each process
opens its own instance with its own restricted role. Only this module imports the `pg` driver.

- Use Drizzle query builders and `db.transaction(async tx => ...)`. Pass the transaction handle
  through the owning feature.
- API tenant setup lives in
  [`client.ts`](client.ts): it sets the
  organization context and locks before feature work runs.
- Infer row types from the tables in
  [`apps/api/src/evals/database/`](../evals/database/). Validate wire
  boundaries with Zod and never expose rows as public contracts.
- `withDatabaseSession` pins a connection for session-scoped locks such as migrations. A failed
  session is discarded, not returned to the pool. A lost `COMMIT` reply rejects the session, so
  the caller must check durable state before retrying.
- Close the pool with `db.$client.end()` after draining.

Raw SQL is kept for role checks, transaction settings, security functions, combined lock checks
and quotas, next to the feature that needs it. SQL values always use Drizzle parameters; dynamic
identifiers come from fixed internal choices, never request text.

Run its tests with `pnpm test apps/api/src/database`. Schema changes follow the
[migration directory](../../migrations-next/).
