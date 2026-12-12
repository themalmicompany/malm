import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect } from 'vitest';
import { openDatabase, type Database } from '../../apps/api/src/database/connection.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

export const baselinePath = fileURLToPath(
  new URL('../../apps/api/migrations-next/0000_baseline.sql', import.meta.url),
);
const controllerDiscoveryPath = fileURLToPath(
  new URL('../../apps/api/migrations-next/0002_controller_discovery.sql', import.meta.url),
);
const droppedFleetsPath = fileURLToPath(
  new URL('../../apps/api/migrations-next/0003_drop_controller_fleets.sql', import.meta.url),
);
const budgetCleanupPath = fileURLToPath(
  new URL('../../apps/api/migrations-next/0004_model_budget_cleanup.sql', import.meta.url),
);
const droppedBudgetsPath = fileURLToPath(
  new URL('../../apps/api/migrations-next/0009_drop_model_budgets.sql', import.meta.url),
);
const planAuthPath = fileURLToPath(
  new URL('../../apps/api/migrations-next/0013_chatgpt_plan.sql', import.meta.url),
);
/** Migrations 0007, 0010 and 0011 shape the secrets table; 0011 renames it from connections. */
const secretMigrationPaths = [
  '0007_controller_oauth_refresh.sql',
  '0010_connection_use.sql',
  '0011_rename_connections_to_secrets.sql',
].map((name) => fileURLToPath(new URL(`../../apps/api/migrations-next/${name}`, import.meta.url)));
/**
 * Migration 0003 drops these baseline tables and migration 0009 drops the model budget columns
 * and their indexes, so the current schema no longer generates them.
 */
export const droppedTable =
  /"malm"\."(?:controller_fleets|node_holds)"|"[a-z_]+_model_allocation"/u;
export const withoutDroppedTables = (sqlText: string) =>
  sqlText
    .split('--> statement-breakpoint\n')
    .filter((statement) => !droppedTable.test(statement))
    .join('--> statement-breakpoint\n')
    .replaceAll('\t"model_budget" jsonb NOT NULL,\n', '');

if (process.env['MALM_REQUIRE_BASELINE_TEST'] === '1' && !dbUrl) {
  throw new Error('MALM_TEST_DATABASE_URL is required when MALM_REQUIRE_BASELINE_TEST=1.');
}

/** Fixed ids keep the seeds readable; the hundred block is organization A, the two hundred B. */
export const id = (value: number) => `9a000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
export const organizationA = { org: id(1), base: 100 };
export const organizationB = { org: id(2), base: 200 };
const organizations = [organizationA, organizationB];

export const configJson = JSON.stringify({ name: 'Baseline evaluation' });
export const executionSelectionJson = JSON.stringify({ manifest: null, trials: [] });
export const checkpointJson = JSON.stringify({
  key: 'baseline/checkpoint',
  bytes: 1,
  sha256: 'a'.repeat(64),
});

const seedStatements = ({ org, base }: { org: string; base: number }) => [
  sql`INSERT INTO auth.organization (id, name, slug, created_at)
      VALUES (${org}::uuid, ${`Baseline ${String(base)}`}, ${`baseline-${String(base)}`}, now())`,
  sql`INSERT INTO malm.organizations (id) VALUES (${org}::uuid)`,
  sql`INSERT INTO malm.secrets (id, org_id, name, kind, use, auth, destinations, encrypted_token, key_id)
      VALUES (${id(base + 1)}::uuid, ${org}::uuid, 'openai', 'static', 'trial',
        ${'{"type":"static"}'}::jsonb,
        ${'["https://api.example.test"]'}::jsonb, 'ciphertext', 'key-v1')`,
  sql`INSERT INTO malm.evaluations (id, org_id, config, created_by_kind, created_by_id)
      VALUES (${id(base + 2)}::uuid, ${org}::uuid, ${configJson}::jsonb, 'api-key', 'key_baseline')`,
  sql`INSERT INTO malm.uploads (id, org_id, evaluation_id)
      VALUES (${id(base + 3)}::uuid, ${org}::uuid, ${id(base + 2)}::uuid)`,
  sql`INSERT INTO malm.publications (id, org_id, subject_kind, subject_id, slug, state,
        published_by_kind, published_by_id)
      VALUES (${id(base + 4)}::uuid, ${org}::uuid, 'evaluation', ${id(base + 2)}::uuid,
        ${`publication-${String(base)}`}, ${'{"phase":"pending"}'}::jsonb, 'api-key', 'key_baseline')`,
  sql`INSERT INTO malm.executions (id, org_id, evaluation_id, config, selection, status,
        created_by_kind, created_by_id)
      VALUES (${id(base + 5)}::uuid, ${org}::uuid, ${id(base + 2)}::uuid, ${configJson}::jsonb,
        ${executionSelectionJson}::jsonb, 'queued', 'api-key', 'key_baseline')`,
  sql`INSERT INTO malm.execution_requests (id, execution_id, org_id, kind, request, resources,
        request_sha256)
      VALUES (${id(base + 6)}::uuid, ${id(base + 5)}::uuid, ${org}::uuid, 'submit',
        ${'{"action":"execute"}'}::jsonb, ${'{"concurrency":1}'}::jsonb, ${'a'.repeat(64)})`,
  sql`INSERT INTO malm.execution_states (execution_id, org_id)
      VALUES (${id(base + 5)}::uuid, ${org}::uuid)`,
  sql`INSERT INTO malm.attempts (execution_id, trial_id, attempt, org_id, request_id,
        request_sha256, scenario_index, agent_index, repetition, status)
      VALUES (${id(base + 5)}::uuid, 's0-a0-r1', 1, ${org}::uuid, ${id(base + 6)}::uuid,
        ${'a'.repeat(64)}, 0, 0, 1, 'queued')`,
  sql`INSERT INTO malm.trial_actions (execution_id, request_id, trial_id, org_id, attempt, kind,
        grade_id, native_checkpoint)
      VALUES (${id(base + 5)}::uuid, ${id(base + 7)}::uuid, 's0-a0-r1', ${org}::uuid, 1, 'grade',
        ${id(base + 8)}::uuid, ${checkpointJson}::jsonb)`,
  sql`INSERT INTO malm.analyses (id, org_id, execution_id, request_id, request_sha256, source,
        reviewer_index, status)
      VALUES (${id(base + 9)}::uuid, ${org}::uuid, ${id(base + 5)}::uuid, ${id(base + 10)}::uuid,
        ${'a'.repeat(64)}, ${'{"kind":"baseline"}'}::jsonb, 0, 'queued')`,
  sql`INSERT INTO malm.report_timings (execution_id, request_id, org_id)
      VALUES (${id(base + 5)}::uuid, ${id(base + 11)}::uuid, ${org}::uuid)`,
  sql`INSERT INTO malm.model_grants (nonce_sha256, org_id, execution_id, scope, expires_at)
      VALUES (${String(base).padEnd(64, 'b')}, ${org}::uuid, ${id(base + 5)}::uuid,
        ${'{"kind":"baseline"}'}::jsonb, now() + interval '1 hour')`,
  sql`INSERT INTO malm.model_calls (id, org_id, execution_id, purpose, provider, model)
      VALUES (${id(base + 12)}::uuid, ${org}::uuid, ${id(base + 5)}::uuid, 'trial', 'anthropic',
        'claude-sonnet-5-5')`,
];

const tenantTables = [
  'secrets',
  'evaluations',
  'uploads',
  'publications',
  'executions',
  'execution_requests',
  'execution_states',
  'attempts',
  'trial_actions',
  'analyses',
  'report_timings',
  'model_grants',
  'model_calls',
] as const;

const everyTenantTable = ['organizations', ...tenantTables];
export const apiTenantTables = everyTenantTable.filter(
  (table) => table !== 'report_timings' && table !== 'model_grants',
);

/**
 * Creates the suite database from the baseline and the migrations that change it, seeds two
 * organizations and opens one pool per runtime role. Tests read the pools from the result.
 */
export const useBaselineDatabase = () => {
  const database: {
    admin?: Database;
    api?: Database;
    suite?: SuiteDatabase;
    rolePools: Map<string, Database>;
    pools: Database[];
  } = { rolePools: new Map(), pools: [] };

  beforeAll(async () => {
    const suite = await createSuiteDatabase('baseline');
    database.suite = suite;
    const admin = openDatabase(suite.url);
    database.admin = admin;
    database.pools.push(admin);
    const scopes = await admin.$client.query("SELECT to_regnamespace('malm') AS schema");
    expect(scopes.rows).toStrictEqual([{ schema: null }]);

    // The baseline is one transaction; the simple-protocol query keeps the
    // drizzle `--> statement-breakpoint` comments as SQL comments.
    await admin.$client.query(await readFile(baselinePath, 'utf8'));
    await admin.$client.query(await readFile(controllerDiscoveryPath, 'utf8'));
    await admin.$client.query(await readFile(droppedFleetsPath, 'utf8'));
    // Migration 0009 drops the model budget columns and the function migration 0004 created.
    await admin.$client.query(await readFile(budgetCleanupPath, 'utf8'));
    await admin.$client.query(await readFile(droppedBudgetsPath, 'utf8'));
    for (const path of secretMigrationPaths) {
      await admin.$client.query(await readFile(path, 'utf8'));
    }
    await admin.$client.query(await readFile(planAuthPath, 'utf8'));
    for (const statement of organizations.flatMap(seedStatements)) {
      await admin.execute(statement);
    }
    await admin.execute(
      sql`UPDATE malm.executions SET is_materialized=false WHERE id IN (${id(105)}::uuid, ${id(205)}::uuid)`,
    );
    await admin.execute(sql`INSERT INTO malm.secrets
      (org_id, name, kind, use, auth, destinations, encrypted_token, key_id)
      VALUES (${organizationA.org}::uuid, 'oauth', 'oauth2', 'trial',
        '{"type":"oauth2","flow":"authorization_code","resource":"https://api.example.test","client_auth":"none","scopes":[]}'::jsonb,
        '["https://api.example.test"]'::jsonb, 'ciphertext', 'key-v1')`);
    await admin.execute(sql`INSERT INTO malm.secrets
      (org_id, name, kind, use, auth, destinations, encrypted_token, key_id, status)
      VALUES (${organizationA.org}::uuid, 'disabled', 'static', 'trial',
        '{"type":"static"}'::jsonb,
        '["https://api.example.test"]'::jsonb, 'ciphertext', 'key-v1', 'disabled')`);

    const password = 'baseline-test-only';
    for (const role of [
      'malm_api',
      'malm_controller',
      'malm_gateway',
      'malm_operator',
      'malm_auth',
    ]) {
      await admin.execute(
        sql`ALTER ROLE ${sql.identifier(role)} LOGIN PASSWORD ${sql.raw(`'${password}'`)}`,
      );
      const connection = new URL(suite.url);
      connection.username = role;
      connection.password = password;
      const pool = openDatabase(connection.toString());
      database.rolePools.set(role, pool);
      database.pools.push(pool);
    }
    const apiPool = database.rolePools.get('malm_api');
    if (!apiPool) {
      throw new Error('The local API role connection was not created.');
    }
    database.api = apiPool;
  });

  afterAll(async () => {
    await Promise.allSettled(database.pools.map((pool) => pool.$client.end()));
    await database.suite?.drop();
  });
  return database;
};
