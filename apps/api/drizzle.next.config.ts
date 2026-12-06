import { defineConfig } from 'drizzle-kit';

/**
 * Generates the `malm`/`auth` migrations in `migrations-next/` from the
 * `next/` table definitions; `src/database/migrate.ts` applies them.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/evals/database/tables/index.ts'],
  out: './migrations-next',
  schemaFilter: ['malm', 'auth', 'public'],
  strict: true,
  verbose: true,
});
