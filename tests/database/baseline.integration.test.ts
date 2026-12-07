import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import {
  openDatabase,
  type Database,
  type Transaction,
} from '../../apps/api/src/database/connection.ts';
import { beginModelCall } from '../../apps/api/src/evals/model-gateway/metering.ts';
import { modelPriceSyncs } from '../../apps/api/src/evals/database/tables/model-prices.ts';
import { organizationRowSchema, postgresErrorSchema } from './baseline.integration.schema.ts';
import {
  dbUrl,
  createSuiteDatabase,
  type SuiteDatabase,
} from '../support/disposable-postgres.fixture.ts';

const run = promisify(execFile);
const apiRoot = fileURLToPath(new URL('../../apps/api/', import.meta.url));
const schemaEntry = fileURLToPath(
  new URL('../../apps/api/src/evals/database/tables/index.ts', import.meta.url),
);
const baselinePath = fileURLToPath(
  new URL('../../apps/api/migrations-next/0000_baseline.sql', import.meta.url),
);
const controllerDiscoveryPath = fileURLToPath(
  new URL('../../apps/api/migrations-next/0002_controller_discovery.sql', import.meta.url),
);
const droppedFleetsPath = fileURLToPath(
  new URL('../../apps/api/migrations-next/0003_drop_controller_fleets.sql', import.meta.url),
);
/** Migration 0003 drops these baseline tables, so the current schema no longer generates them. */
const droppedTable = /"malm"\."(?:controller_fleets|node_holds)"/u;
const withoutDroppedTables = (sqlText: string) =>
  sqlText
    .split('--> statement-breakpoint\n')
    .filter((statement) => !droppedTable.test(statement))
    .join('--> statement-breakpoint\n');
const drizzleKit = fileURLToPath(
  new URL('../../apps/api/node_modules/.bin/drizzle-kit', import.meta.url),
);
const beginMarker = '-- BEGIN GENERATED (drizzle-kit 0000_baseline)\n';
const endMarker = '\n\n-- END GENERATED';

const generatedSection = (sqlText: string) => {
  const start = sqlText.indexOf(beginMarker);
  const end = sqlText.indexOf(endMarker);
  if (start < 0 || end < 0) {
    throw new Error('The baseline lost its generated-section markers.');
  }
  return sqlText.slice(start + beginMarker.length, end).trimEnd();
};

describe('the baseline is generated from the next/ schemas', () => {
  test('drizzle-kit check accepts the committed migrations', async () => {
    const { stdout, stderr } = await run(
      drizzleKit,
      ['check', '--config', 'drizzle.next.config.ts'],
      { cwd: apiRoot },
    );
    expect(`${stdout}${stderr}`).not.toMatch(/error|drift/iu);
  });

  test('regenerating the schema reproduces the committed SQL', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'malm-baseline-'));
    try {
      // A plain object default export keeps the temp config independent of the
      // repository's module resolution.
      const config = {
        dialect: 'postgresql',
        schema: [schemaEntry],
        out: join(directory, 'migrations'),
        schemaFilter: ['malm', 'auth', 'public'],
      };
      await writeFile(
        join(directory, 'drizzle.config.ts'),
        `export default ${JSON.stringify(config)};\n`,
      );
      await run(
        drizzleKit,
        ['generate', '--config', join(directory, 'drizzle.config.ts'), '--name', 'baseline'],
        { cwd: directory },
      );
      const regenerated = await readFile(join(directory, 'migrations/0000_baseline.sql'), 'utf8');
      const committed = await readFile(baselinePath, 'utf8');
      // Migration 0002 alters the controller policies to the missing-ok form of
      // the setting; apps/api policies.test.ts proves the snapshot matches it.
      // Migration 0005 adds execution_states.capacity_wait after the baseline; migration 0006
      // adds executions.review_agents and analyses.reviewer_agent. Migration 0007 lets the
      // controller read OAuth Connections and store a refreshed token.
      const baselineForm = regenerated
        .replace("AND kind IN ('static', 'oauth2') AND status", "AND kind = 'static' AND status")
        .replace(/CREATE POLICY "connections_controller_refresh" [^\n]*\n/u, '')
        .replaceAll("current_setting('malm.org_id', true)", "current_setting('malm.org_id')")
        .replace('\t"capacity_wait" jsonb,\n', '')
        .replace('\t"review_agents" jsonb DEFAULT \'[]\'::jsonb NOT NULL,\n', '')
        .replace('\t"reviewer_agent" jsonb NOT NULL,\n', '');
      expect(baselineForm.trimEnd()).toBe(withoutDroppedTables(generatedSection(committed)));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

if (process.env['MALM_REQUIRE_BASELINE_TEST'] === '1' && !dbUrl) {
  throw new Error('MALM_TEST_DATABASE_URL is required when MALM_REQUIRE_BASELINE_TEST=1.');
}

/** Fixed ids keep the seeds readable; the hundred block is organization A, the two hundred B. */
const id = (value: number) => `9a000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const organizationA = { org: id(1), base: 100 };
const organizationB = { org: id(2), base: 200 };
const organizations = [organizationA, organizationB];

const configJson = JSON.stringify({ name: 'Baseline evaluation' });
const executionSelectionJson = JSON.stringify({ manifest: null, trials: [] });
const modelBudgetJson = JSON.stringify({ calls: 0, tokens: 0 });
const checkpointJson = JSON.stringify({
  key: 'baseline/checkpoint',
  bytes: 1,
  sha256: 'a'.repeat(64),
});

const seedStatements = ({ org, base }: { org: string; base: number }) => [
  sql`INSERT INTO auth.organization (id, name, slug, created_at)
      VALUES (${org}::uuid, ${`Baseline ${String(base)}`}, ${`baseline-${String(base)}`}, now())`,
  sql`INSERT INTO malm.organizations (id) VALUES (${org}::uuid)`,
  sql`INSERT INTO malm.connections (id, org_id, name, kind, auth, destinations, encrypted_token, key_id)
      VALUES (${id(base + 1)}::uuid, ${org}::uuid, 'openai', 'static',
        ${'{"type":"static","fields":["value"]}'}::jsonb,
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
        request_sha256, scenario_index, agent_index, repetition, status, model_budget)
      VALUES (${id(base + 5)}::uuid, 's0-a0-r1', 1, ${org}::uuid, ${id(base + 6)}::uuid,
        ${'a'.repeat(64)}, 0, 0, 1, 'queued', ${modelBudgetJson}::jsonb)`,
  sql`INSERT INTO malm.trial_actions (execution_id, request_id, trial_id, org_id, attempt, kind,
        grade_id, native_checkpoint, model_budget)
      VALUES (${id(base + 5)}::uuid, ${id(base + 7)}::uuid, 's0-a0-r1', ${org}::uuid, 1, 'grade',
        ${id(base + 8)}::uuid, ${checkpointJson}::jsonb, ${modelBudgetJson}::jsonb)`,
  sql`INSERT INTO malm.analyses (id, org_id, execution_id, request_id, request_sha256, source,
        reviewer_index, model_budget, status)
      VALUES (${id(base + 9)}::uuid, ${org}::uuid, ${id(base + 5)}::uuid, ${id(base + 10)}::uuid,
        ${'a'.repeat(64)}, ${'{"kind":"baseline"}'}::jsonb, 0, ${modelBudgetJson}::jsonb, 'queued')`,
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
  'connections',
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
const apiTenantTables = everyTenantTable.filter(
  (table) => table !== 'report_timings' && table !== 'model_grants',
);

describe.skipIf(!dbUrl)('the fresh baseline on an isolated PostgreSQL 18', () => {
  let admin: Database;
  let api: Database;
  const rolePools = new Map<string, Database>();
  const pools: Database[] = [];
  let suiteDatabase: SuiteDatabase;

  beforeAll(async () => {
    suiteDatabase = await createSuiteDatabase('baseline');
    admin = openDatabase(suiteDatabase.url);
    pools.push(admin);
    const scopes = await admin.$client.query("SELECT to_regnamespace('malm') AS schema");
    expect(scopes.rows).toStrictEqual([{ schema: null }]);

    // The baseline is one transaction; the simple-protocol query keeps the
    // drizzle `--> statement-breakpoint` comments as SQL comments.
    await admin.$client.query(await readFile(baselinePath, 'utf8'));
    await admin.$client.query(await readFile(controllerDiscoveryPath, 'utf8'));
    await admin.$client.query(await readFile(droppedFleetsPath, 'utf8'));
    for (const statement of organizations.flatMap(seedStatements)) {
      await admin.execute(statement);
    }
    await admin.execute(
      sql`UPDATE malm.executions SET is_materialized=false WHERE id IN (${id(105)}::uuid, ${id(205)}::uuid)`,
    );
    await admin.execute(sql`INSERT INTO malm.connections
      (org_id, name, kind, auth, destinations, encrypted_token, key_id)
      VALUES (${organizationA.org}::uuid, 'oauth', 'oauth2',
        '{"type":"oauth2","flow":"authorization_code","resource":"https://api.example.test","client_auth":"none","scopes":[]}'::jsonb,
        '["https://api.example.test"]'::jsonb, 'ciphertext', 'key-v1')`);
    await admin.execute(sql`INSERT INTO malm.connections
      (org_id, name, kind, auth, destinations, encrypted_token, key_id, status)
      VALUES (${organizationA.org}::uuid, 'disabled', 'static',
        '{"type":"static","fields":["value"]}'::jsonb,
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
      const connection = new URL(suiteDatabase.url);
      connection.username = role;
      connection.password = password;
      const pool = openDatabase(connection.toString());
      rolePools.set(role, pool);
      pools.push(pool);
    }
    const apiPool = rolePools.get('malm_api');
    if (!apiPool) {
      throw new Error('The local API role connection was not created.');
    }
    api = apiPool;
  });

  afterAll(async () => {
    await Promise.allSettled(pools.map((pool) => pool.$client.end()));
    await suiteDatabase.drop();
  });

  test('creates the roles, the completion marker and forced tenant RLS', async () => {
    expect(
      (
        await admin.execute(
          sql`SELECT rolname FROM pg_roles WHERE rolname IN ('malm_api','malm_auth','malm_controller','malm_discovery','malm_gateway','malm_operator') ORDER BY rolname`,
        )
      ).rows,
    ).toStrictEqual([
      { rolname: 'malm_api' },
      { rolname: 'malm_auth' },
      { rolname: 'malm_controller' },
      { rolname: 'malm_discovery' },
      { rolname: 'malm_gateway' },
      { rolname: 'malm_operator' },
    ]);
    expect(
      (await admin.execute(sql`SELECT to_regclass('public.malm_schema_complete') AS marker`)).rows,
    ).toStrictEqual([{ marker: 'malm_schema_complete' }]);

    // The price catalog is global reference data and stays outside tenant RLS.
    const globalTables = new Set(['model_price_syncs', 'model_prices']);
    const expected = [
      'analyses',
      'attempts',
      'connections',
      'evaluations',
      'execution_requests',
      'execution_states',
      'executions',
      'model_calls',
      'model_grants',
      'model_price_syncs',
      'model_prices',
      'organizations',
      'publications',
      'report_timings',
      'trial_actions',
      'uploads',
    ].map((table) => ({
      table_name: table,
      enabled: !globalTables.has(table),
      forced: !globalTables.has(table),
    }));
    expect(
      (
        await admin.execute(sql`
          SELECT c.relname AS table_name, c.relrowsecurity AS enabled,
            c.relforcerowsecurity AS forced
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'malm' AND c.relkind = 'r'
          ORDER BY c.relname`)
      ).rows,
    ).toStrictEqual(expected);
  });

  test('controller RLS fails closed and discovery exposes only tenant and entity ids', async () => {
    const result = await admin.transaction(async (tx) => {
      await tx.execute(sql.raw('SET LOCAL ROLE malm_controller'));
      const unscoped = await tx.execute(sql`SELECT count(*)::int AS count FROM malm.executions`);
      await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
      const scoped = await tx.execute(sql`SELECT id::text FROM malm.executions ORDER BY id`);
      const candidates = await tx.execute(
        sql`SELECT * FROM malm.pending_controller_materializations(8)`,
      );
      const analyses = await tx.execute(
        sql`SELECT * FROM malm.pending_controller_analyses(${id(999)}::uuid, 8)`,
      );
      return {
        unscoped: unscoped.rows,
        scoped: scoped.rows,
        candidates: candidates.rows,
        analyses: analyses.rows,
      };
    });
    expect(result.unscoped).toStrictEqual([{ count: 0 }]);
    expect(result.scoped).toStrictEqual([{ id: id(105) }]);
    expect(result.candidates).toStrictEqual([
      { org_id: organizationA.org, execution_id: id(105) },
      { org_id: organizationB.org, execution_id: id(205) },
    ]);
    expect(result.analyses).toStrictEqual([
      { org_id: organizationA.org, analysis_id: id(109) },
      { org_id: organizationB.org, analysis_id: id(209) },
    ]);

    const privileges = await admin.execute(sql`SELECT
      has_function_privilege('malm_controller', 'malm.pending_controller_materializations(integer)', 'EXECUTE') AS controller_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_materializations(integer)', 'EXECUTE') AS api_execute,
      has_function_privilege('malm_controller', 'malm.pending_controller_analyses(uuid,integer)', 'EXECUTE') AS controller_analysis_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_analyses(uuid,integer)', 'EXECUTE') AS api_analysis_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_attempt_executions(uuid,integer,integer)', 'EXECUTE') AS api_attempt_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_recovery_executions(uuid,uuid,text,integer,integer)', 'EXECUTE') AS api_recovery_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_reviews(uuid,uuid[],text[],integer)', 'EXECUTE') AS api_review_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_preparations(integer)', 'EXECUTE') AS api_preparation_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_action_recoveries(uuid,uuid,integer)', 'EXECUTE') AS api_action_recovery_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_saved_actions(integer)', 'EXECUTE') AS api_saved_action_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_reports(uuid,integer)', 'EXECUTE') AS api_report_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_expired_executions(integer)', 'EXECUTE') AS api_expired_execute,
      has_function_privilege('malm_api', 'malm.pending_controller_cleanup_executions(uuid,integer)', 'EXECUTE') AS api_cleanup_execute,
      has_function_privilege('malm_api', 'malm.controller_held_attempts(uuid)', 'EXECUTE') AS api_held_execute,
      has_function_privilege('malm_api', 'malm.controller_attempt_counts(uuid,jsonb)', 'EXECUTE') AS api_counts_execute,
      has_function_privilege('malm_controller', 'malm.pending_controller_cleanup_executions(uuid,integer)', 'EXECUTE') AS controller_cleanup_execute,
      has_function_privilege('malm_controller', 'malm.controller_held_attempts(uuid)', 'EXECUTE') AS controller_held_execute,
      has_function_privilege('malm_controller', 'malm.controller_attempt_counts(uuid,jsonb)', 'EXECUTE') AS controller_counts_execute,
      has_function_privilege('malm_operator', 'malm.publication_connections_present()', 'EXECUTE') AS operator_connections_present_execute,
      has_function_privilege('malm_api', 'malm.publication_connections_present()', 'EXECUTE') AS api_connections_present_execute`);
    const owners = await admin.execute(sql`SELECT r.rolcanlogin,r.rolbypassrls,
      count(*)::int AS function_count,bool_and(p.proowner=r.oid) AS owned,
      bool_and(p.prosecdef) AS security_definer,
      bool_and(p.proconfig @> ARRAY['search_path=pg_catalog, malm']) AS fixed_search_path
      FROM pg_roles r JOIN pg_proc p ON p.proowner=r.oid
      WHERE r.rolname='malm_discovery' AND p.pronamespace='malm'::regnamespace
        AND p.proname IN (
          'pending_controller_materializations','pending_controller_analyses',
          'pending_controller_attempt_executions','pending_controller_recovery_executions',
          'pending_controller_reviews','pending_controller_preparations',
          'pending_controller_action_recoveries','pending_controller_saved_actions',
          'pending_controller_reports','pending_controller_expired_executions',
          'pending_controller_cleanup_executions',
          'controller_held_attempts','controller_attempt_counts',
          'publication_connections_present')
      GROUP BY r.rolcanlogin,r.rolbypassrls`);
    expect(owners.rows).toStrictEqual([
      {
        rolcanlogin: false,
        rolbypassrls: true,
        function_count: 14,
        owned: true,
        security_definer: true,
        fixed_search_path: true,
      },
    ]);
    expect(privileges.rows).toStrictEqual([
      {
        controller_execute: true,
        api_execute: false,
        controller_analysis_execute: true,
        api_analysis_execute: false,
        api_attempt_execute: false,
        api_recovery_execute: false,
        api_review_execute: false,
        api_preparation_execute: false,
        api_action_recovery_execute: false,
        api_saved_action_execute: false,
        api_report_execute: false,
        api_expired_execute: false,
        api_cleanup_execute: false,
        api_held_execute: false,
        api_counts_execute: false,
        controller_cleanup_execute: true,
        controller_held_execute: true,
        controller_counts_execute: true,
        operator_connections_present_execute: true,
        api_connections_present_execute: false,
      },
    ]);
  });

  test('tenant and execute guards detect deliberate mutations', async () => {
    const visible = await admin.transaction(async (tx) => {
      await tx.execute(
        sql`ALTER POLICY executions_controller ON malm.executions USING (true) WITH CHECK (true)`,
      );
      await tx.execute(sql.raw('SET LOCAL ROLE malm_controller'));
      await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
      const rows = await tx.execute(sql`SELECT id::text FROM malm.executions ORDER BY id`);
      await tx.execute(sql.raw('RESET ROLE'));
      await tx.execute(
        sql`ALTER POLICY executions_controller ON malm.executions USING (org_id = current_setting('malm.org_id', true)::uuid) WITH CHECK (org_id = current_setting('malm.org_id', true)::uuid)`,
      );
      return rows;
    });
    const executionIds = visible.rows.map((row) => row['id']);
    expect(executionIds).toContain(id(205));
    expect(() => {
      expect(executionIds).toStrictEqual([id(105)]);
    }).toThrow();

    const granted = await admin.transaction(async (tx) => {
      await tx.execute(
        sql`GRANT EXECUTE ON FUNCTION malm.pending_controller_materializations(integer) TO malm_api`,
      );
      const privilege = await tx.execute(sql`SELECT has_function_privilege('malm_api',
        'malm.pending_controller_materializations(integer)', 'EXECUTE') AS allowed`);
      await tx.execute(
        sql`REVOKE EXECUTE ON FUNCTION malm.pending_controller_materializations(integer) FROM malm_api`,
      );
      return privilege;
    });
    expect(granted.rows).toStrictEqual([{ allowed: true }]);
    expect(() => {
      expect(granted.rows[0]?.['allowed']).toBe(false);
    }).toThrow();
  });

  test('isolates every tenant table between two organizations', async () => {
    const visibleTo = async (org: string) =>
      api.transaction(async (tx) => {
        const other = org === organizationA.org ? organizationB.org : organizationA.org;
        await tx.execute(sql`SELECT set_config('malm.org_id', ${org}, true)`);
        const rows: Record<string, number> = {};
        for (const table of apiTenantTables) {
          const column = table === 'organizations' ? 'id' : 'org_id';
          const result = await tx.execute(
            sql.raw(
              `SELECT count(*)::int AS visible, count(*) FILTER (WHERE ${column} = '${other}')::int AS foreign_rows FROM malm."${table}"`,
            ),
          );
          expect({ table, rows: result.rows }).toStrictEqual({
            table,
            rows: [
              {
                visible: table === 'connections' && org === organizationA.org ? 3 : 1,
                foreign_rows: 0,
              },
            ],
          });
          rows[table] = table === 'connections' && org === organizationA.org ? 3 : 1;
        }
        return rows;
      });

    const expectedFor = (org: string) =>
      Object.fromEntries(
        apiTenantTables.map((table) => [
          table,
          table === 'connections' && org === organizationA.org ? 3 : 1,
        ]),
      );
    expect(await visibleTo(organizationA.org)).toStrictEqual(expectedFor(organizationA.org));
    expect(await visibleTo(organizationB.org)).toStrictEqual(expectedFor(organizationB.org));
  });

  test('rejects a write for another organization', async () => {
    const failure = await api
      .transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
        await tx.execute(
          sql`INSERT INTO malm.connections (org_id, name, kind, auth, destinations, encrypted_token,
                key_id)
              VALUES (${organizationB.org}::uuid, 'cross-org', 'static',
                ${'{"type":"static","fields":["value"]}'}::jsonb,
                ${'["https://api.example.test"]'}::jsonb, 'ciphertext', 'key-v1')`,
        );
      })
      .catch((error: unknown) => error);
    const cause = failure instanceof Error ? failure.cause : undefined;
    expect(cause instanceof Error ? cause.message : String(cause)).toMatch(/row-level security/u);
  });

  test('gateway reads only its organization from its five tenant tables', async () => {
    const rows = await admin.transaction(async (tx) => {
      await tx.execute(sql.raw('SET LOCAL ROLE malm_gateway'));
      await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
      const tables = ['executions', 'attempts', 'trial_actions', 'analyses'] as const;
      const visible: Record<
        'executions' | 'attempts' | 'trial_actions' | 'analyses' | 'model_calls',
        string[]
      > = {
        executions: [],
        attempts: [],
        trial_actions: [],
        analyses: [],
        model_calls: [],
      };
      for (const table of tables) {
        const result = await tx.execute(sql.raw(`SELECT org_id::text FROM malm."${table}"`));
        visible[table] = result.rows.map((row) => organizationRowSchema.parse(row).org_id);
      }
      // The gateway reads model calls through its narrowed column grant, so it
      // identifies its rows by id rather than by the ungranted org_id column.
      const calls = await tx.execute(sql`SELECT id::text AS id FROM malm.model_calls ORDER BY id`);
      visible.model_calls = calls.rows.map((row) => String(row['id']));
      return visible;
    });
    expect(rows).toStrictEqual({
      executions: [organizationA.org],
      attempts: [organizationA.org],
      trial_actions: [organizationA.org],
      analyses: [organizationA.org],
      model_calls: [id(112)],
    });
  });

  test('each runtime role has one allowed query and one denied query', async () => {
    const allowed = [
      ['malm_api', sql`SELECT id FROM malm.executions`],
      ['malm_controller', sql`SELECT execution_id FROM malm.attempts`],
      ['malm_gateway', sql`SELECT id FROM malm.model_prices LIMIT 1`],
      ['malm_operator', sql`SELECT id FROM malm.publications`],
      ['malm_auth', sql`SELECT id FROM malm.organizations`],
      ['malm_discovery', sql`SELECT nonce_sha256 FROM malm.model_grants`],
    ] as const;
    const denied = [
      ['malm_api', sql`SELECT nonce_sha256 FROM malm.model_grants`],
      ['malm_controller', sql`SELECT id FROM malm.model_prices`],
      ['malm_gateway', sql`SELECT org_id FROM malm.model_calls`],
      ['malm_operator', sql`SELECT trial_id FROM malm.attempts`],
      ['malm_auth', sql`SELECT id FROM malm.evaluations`],
      ['malm_discovery', sql`SELECT id FROM malm.evaluations`],
    ] as const;

    /** Runs one statement as a runtime role; discovery owns functions but cannot log in. */
    const statementAs = async (role: string, statement: ReturnType<typeof sql>) => {
      const pool = rolePools.get(role);
      if (pool) {
        return pool.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
          return tx.execute(statement);
        });
      }
      return admin.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
        await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
        return tx.execute(statement);
      });
    };

    for (const [role, statement] of allowed) {
      expect((await statementAs(role, statement)).command).toBe('SELECT');
    }

    for (const [role, statement] of denied) {
      const failure = await statementAs(role, statement).then(
        () => null,
        (error: unknown) => error,
      );
      expect(postgresErrorSchema.parse(failure).cause.code).toBe('42501');
    }
  });

  test('API and controller grants allow only the requested runtime updates', async () => {
    const privileges = await admin.execute(sql`
      SELECT
        has_table_privilege('malm_api', 'malm.evaluations', 'SELECT') AS evaluation_select,
        has_table_privilege('malm_api', 'malm.evaluations', 'INSERT') AS evaluation_table_insert,
        has_column_privilege('malm_api', 'malm.evaluations', 'config', 'INSERT') AS evaluation_config_insert,
        has_column_privilege('malm_api', 'malm.evaluations', 'revision', 'UPDATE') AS evaluation_revision_update,
        has_column_privilege('malm_api', 'malm.evaluations', 'updated_at', 'UPDATE') AS evaluation_updated_at_update,
        has_table_privilege('malm_api', 'malm.uploads', 'SELECT') AS upload_select,
        has_table_privilege('malm_api', 'malm.uploads', 'INSERT') AS upload_table_insert,
        has_column_privilege('malm_api', 'malm.uploads', 'evaluation_id', 'INSERT') AS upload_evaluation_id_insert,
        has_column_privilege('malm_api', 'malm.uploads', 'completed_at', 'UPDATE') AS upload_completed_at_update,
        has_table_privilege('malm_api', 'malm.publications', 'SELECT') AS publication_select,
        has_table_privilege('malm_api', 'malm.publications', 'INSERT') AS publication_table_insert,
        has_column_privilege('malm_api', 'malm.publications', 'subject_id', 'INSERT') AS publication_subject_id_insert,
        has_column_privilege('malm_api', 'malm.publications', 'withdrawn_at', 'UPDATE') AS publication_withdrawn_at_update,
        has_table_privilege('malm_api', 'malm.executions', 'DELETE') AS execution_delete,
        has_table_privilege('malm_api', 'malm.report_timings', 'SELECT') AS api_report_timings_select,
        has_table_privilege('malm_api', 'malm.model_grants', 'SELECT') AS api_model_grants_select,
        has_column_privilege('malm_api', 'malm.organizations', 'created_at', 'SELECT') AS api_organization_created_at_select,
        has_column_privilege('malm_api', 'malm.organizations', 'status', 'SELECT') AS api_organization_status_select,
        has_column_privilege('malm_api', 'malm.executions', 'cancel_requested_at', 'UPDATE') AS api_execution_cancel_update,
        has_column_privilege('malm_api', 'malm.executions', 'materialized_count', 'UPDATE') AS api_execution_materialized_count_update,
        has_column_privilege('malm_api', 'malm.execution_requests', 'superseded_at', 'UPDATE') AS api_request_superseded_update,
        has_column_privilege('malm_api', 'malm.attempts', 'status', 'UPDATE') AS api_attempt_status_update,
        has_column_privilege('malm_api', 'malm.attempts', 'model_budget', 'UPDATE') AS api_attempt_model_budget_update,
        has_column_privilege('malm_api', 'malm.trial_actions', 'state', 'UPDATE') AS api_trial_action_state_update,
        has_column_privilege('malm_api', 'malm.trial_actions', 'model_budget', 'UPDATE') AS api_trial_action_model_budget_update,
        has_column_privilege('malm_api', 'malm.analyses', 'cancel_requested_at', 'UPDATE') AS api_analysis_cancel_update,
        has_column_privilege('malm_api', 'malm.analyses', 'model_budget', 'UPDATE') AS api_analysis_model_budget_update,
        has_column_privilege('malm_controller', 'malm.executions', 'status', 'UPDATE') AS controller_execution_status_update,
        has_column_privilege('malm_controller', 'malm.executions', 'materialized_count', 'UPDATE') AS controller_execution_materialized_count_update,
        has_column_privilege('malm_controller', 'malm.attempts', 'status', 'UPDATE') AS controller_attempt_status_update,
        has_column_privilege('malm_controller', 'malm.attempts', 'model_budget', 'UPDATE') AS controller_attempt_model_budget_update,
        has_column_privilege('malm_controller', 'malm.trial_actions', 'state', 'UPDATE') AS controller_trial_action_state_update,
        has_column_privilege('malm_controller', 'malm.trial_actions', 'model_budget', 'UPDATE') AS controller_trial_action_model_budget_update,
        has_column_privilege('malm_controller', 'malm.analyses', 'status', 'UPDATE') AS controller_analysis_status_update,
        has_column_privilege('malm_controller', 'malm.analyses', 'model_budget', 'UPDATE') AS controller_analysis_model_budget_update,
        has_table_privilege('malm_gateway', 'malm.model_grants', 'SELECT') AS gateway_model_grants_select,
        has_table_privilege('malm_gateway', 'malm.model_calls', 'SELECT') AS gateway_model_calls_select,
        has_table_privilege('malm_gateway', 'malm.model_price_syncs', 'SELECT') AS gateway_model_price_syncs_select,
        has_column_privilege('malm_gateway', 'malm.model_price_syncs', 'source', 'SELECT') AS gateway_price_sync_source_select,
        has_column_privilege('malm_gateway', 'malm.model_price_syncs', 'checked_at', 'SELECT') AS gateway_price_sync_checked_at_select,
        has_column_privilege('malm_gateway', 'malm.model_price_syncs', 'status', 'SELECT') AS gateway_price_sync_status_select,
        has_column_privilege('malm_gateway', 'malm.model_calls', 'id', 'SELECT') AS gateway_model_call_id_select,
        has_column_privilege('malm_gateway', 'malm.model_calls', 'org_id', 'SELECT') AS gateway_model_call_org_select,
        has_table_privilege('malm_gateway', 'malm.model_calls', 'INSERT') AS gateway_model_calls_table_insert,
        has_table_privilege('malm_gateway', 'malm.model_prices', 'INSERT') AS gateway_model_prices_table_insert,
        has_column_privilege('malm_gateway', 'malm.model_calls', 'usage', 'UPDATE') AS gateway_model_call_usage_update,
        has_column_privilege('malm_gateway', 'malm.model_calls', 'org_id', 'UPDATE') AS gateway_model_call_org_update,
        has_column_privilege('malm_gateway', 'malm.model_price_syncs', 'status', 'INSERT') AS gateway_price_sync_status_insert,
        has_column_privilege('malm_gateway', 'malm.organizations', 'created_at', 'SELECT') AS gateway_organization_created_at_select,
        has_column_privilege('malm_gateway', 'malm.organizations', 'status', 'SELECT') AS gateway_organization_status_select
    `);
    expect(privileges.rows).toStrictEqual([
      {
        evaluation_select: true,
        evaluation_table_insert: false,
        evaluation_config_insert: true,
        evaluation_revision_update: true,
        evaluation_updated_at_update: true,
        upload_select: true,
        upload_table_insert: false,
        upload_evaluation_id_insert: true,
        upload_completed_at_update: true,
        publication_select: true,
        publication_table_insert: false,
        publication_subject_id_insert: true,
        publication_withdrawn_at_update: true,
        execution_delete: false,
        api_report_timings_select: false,
        api_model_grants_select: false,
        api_organization_created_at_select: false,
        api_organization_status_select: true,
        api_execution_cancel_update: true,
        api_execution_materialized_count_update: false,
        api_request_superseded_update: true,
        api_attempt_status_update: true,
        api_attempt_model_budget_update: false,
        api_trial_action_state_update: true,
        api_trial_action_model_budget_update: false,
        api_analysis_cancel_update: true,
        api_analysis_model_budget_update: false,
        controller_execution_status_update: true,
        controller_execution_materialized_count_update: true,
        controller_attempt_status_update: true,
        controller_attempt_model_budget_update: true,
        controller_trial_action_state_update: true,
        controller_trial_action_model_budget_update: true,
        controller_analysis_status_update: true,
        controller_analysis_model_budget_update: true,
        gateway_model_grants_select: false,
        gateway_model_calls_select: false,
        gateway_model_price_syncs_select: false,
        gateway_price_sync_source_select: true,
        gateway_price_sync_checked_at_select: true,
        gateway_price_sync_status_select: false,
        gateway_model_call_id_select: true,
        gateway_model_call_org_select: false,
        gateway_model_calls_table_insert: true,
        gateway_model_prices_table_insert: true,
        gateway_model_call_usage_update: true,
        gateway_model_call_org_update: false,
        gateway_price_sync_status_insert: true,
        gateway_organization_created_at_select: false,
        gateway_organization_status_select: true,
      },
    ]);
  });

  test('the gateway writes model calls and price-sync state through its grants', async () => {
    const gateway = rolePools.get('malm_gateway');
    if (!gateway) {
      throw new Error('The local gateway connection was not created.');
    }
    const model = 'deepseek-chat';
    const usage = { input: 3, output: 4, cache_read: 0, cache_write: 0, cache_write_1h: 0 };
    const finish = await beginModelCall(gateway, {
      org_id: organizationA.org,
      execution_id: id(105),
      trial_id: 's0-a0-r1',
      attempt: 1,
      request_id: id(120),
      purpose: 'task',
      provider: 'deepseek',
      model,
    });
    await finish({ usage, model, tier: 'standard' });

    const calls = await admin.execute(sql`
      SELECT status, usage, cost_usd, price_id
      FROM malm.model_calls
      WHERE org_id = ${organizationA.org}::uuid AND execution_id = ${id(105)}::uuid
        AND provider = 'deepseek' AND model = ${model}
    `);
    expect(calls.rows).toStrictEqual([
      { status: 'complete', usage, cost_usd: null, price_id: null },
    ]);

    const first = new Date('2026-12-04T00:00:00.000Z');
    const second = new Date('2026-12-04T00:01:00.000Z');
    for (const checkedAt of [first, second]) {
      await gateway
        .insert(modelPriceSyncs)
        .values({ source: 'litellm', checked_at: checkedAt, succeeded_at: checkedAt, status: 'ok' })
        .onConflictDoUpdate({
          target: modelPriceSyncs.source,
          set: { checked_at: checkedAt, succeeded_at: checkedAt, status: 'ok' },
        });
    }
    const syncs = await admin.select().from(modelPriceSyncs);
    expect(syncs).toStrictEqual([
      { source: 'litellm', checked_at: second, succeeded_at: second, status: 'ok' },
    ]);
  });

  test('trial action request hashes are nullable but must be lowercase SHA-256', async () => {
    const failure = await admin
      .execute(
        sql`
        INSERT INTO malm.trial_actions (execution_id, request_id, trial_id, org_id, attempt,
          kind, grade_id, request_sha256, native_checkpoint, model_budget)
        VALUES (${id(105)}::uuid, ${id(120)}::uuid, 's0-a0-r1', ${organizationA.org}::uuid, 1,
          'grade', ${id(121)}::uuid, 'bad-hash', ${checkpointJson}::jsonb, ${modelBudgetJson}::jsonb)
      `,
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(postgresErrorSchema.parse(failure).cause.code).toBe('23514');
  });

  test('scopes controller and gateway access and denies connections to the gateway and operator', async () => {
    const asRole = <T>(role: string, operation: (tx: Transaction) => Promise<T>): Promise<T> =>
      admin.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
        return operation(tx);
      });

    const controllerConnections = await asRole('malm_controller', async (tx) => {
      await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
      return tx.execute(sql`SELECT name FROM malm.connections`);
    });
    expect(controllerConnections.rows).toStrictEqual([{ name: 'openai' }]);

    for (const role of ['malm_gateway', 'malm_operator']) {
      const privilege = await admin.execute(
        sql`SELECT has_table_privilege(${role}, 'malm.connections', 'SELECT') AS allowed`,
      );
      expect(privilege.rows).toStrictEqual([{ allowed: false }]);
      const error = await asRole(role, (tx) =>
        tx.execute(sql`SELECT * FROM malm.connections`),
      ).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(postgresErrorSchema.parse(error).cause.code).toBe('42501');
    }
  });

  test('role policies block cross-organization reads, updates and deletes', async () => {
    const roles = ['malm_api', 'malm_controller', 'malm_gateway', 'malm_operator'];
    const attempt = async (role: string, query: (tx: Transaction) => Promise<unknown>) =>
      admin
        .transaction(async (tx) => {
          await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
          await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
          return query(tx);
        })
        .then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        );
    const blocked = (outcome: { result?: unknown; error?: unknown }) => {
      if ('error' in outcome) {
        expect(postgresErrorSchema.parse(outcome.error).cause.code).toBe('42501');
      } else {
        expect(outcome.result).toMatchObject({ rows: [] });
        expect(outcome.result).toMatchObject({ rowCount: 0 });
      }
    };

    for (const role of roles) {
      if (role === 'malm_operator') {
        // The operator scans publications and executions across tenancies.
        expect(
          await attempt(role, (tx) =>
            tx.execute(
              sql`SELECT id FROM malm.executions WHERE org_id = ${organizationB.org}::uuid`,
            ),
          ),
        ).toMatchObject({ result: { rowCount: 1 } });
      } else {
        blocked(
          await attempt(role, (tx) =>
            tx.execute(
              sql`SELECT id FROM malm.executions WHERE org_id = ${organizationB.org}::uuid`,
            ),
          ),
        );
      }
      blocked(
        await attempt(role, (tx) =>
          tx.execute(
            sql`UPDATE malm.executions SET status = 'failed' WHERE org_id = ${organizationB.org}::uuid`,
          ),
        ),
      );
      blocked(
        await attempt(role, (tx) =>
          tx.execute(sql`DELETE FROM malm.executions WHERE org_id = ${organizationB.org}::uuid`),
        ),
      );
    }
  });

  test('API cannot publish another organization evaluation or execution', async () => {
    for (const [kind, subject] of [
      ['evaluation', id(202)],
      ['execution', id(205)],
    ] as const) {
      const error = await admin
        .transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL ROLE malm_api`);
          await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
          await tx.execute(sql`INSERT INTO malm.publications
            (org_id, subject_kind, subject_id, slug, state, published_by_kind, published_by_id)
            VALUES (${organizationA.org}::uuid, ${kind}, ${subject}::uuid,
              ${`cross-org-${kind}`}, '{"phase":"pending"}'::jsonb, 'api-key', 'key_baseline')`);
        })
        .then(
          () => null,
          (caught: unknown) => caught,
        );
      expect(postgresErrorSchema.parse(error).cause.code).toBe('23503');
    }
  });

  test('controller discovery and cleanup functions see every organization without exposing rows', async () => {
    const controllerId = id(500);
    const held = [id(105), id(205)];
    await admin.execute(sql`UPDATE malm.attempts
      SET controller_id = ${controllerId}::uuid, controller_epoch = 1,
        lease_expires_at = clock_timestamp() + interval '1 hour'
      WHERE execution_id IN (${held[0]}::uuid, ${held[1]}::uuid)`);
    try {
      const result = await admin.transaction(async (tx) => {
        await tx.execute(sql.raw('SET LOCAL ROLE malm_controller'));
        return {
          held: (
            await tx.execute(
              sql`SELECT malm.controller_held_attempts(${controllerId}::uuid) AS count`,
            )
          ).rows,
          counts: (
            await tx.execute(
              sql`SELECT * FROM malm.controller_attempt_counts(${controllerId}::uuid, '[]'::jsonb)
                ORDER BY status, retention_state`,
            )
          ).rows,
        };
      });
      // Two organizations hold one unreleased attempt each; the controller role
      // reads neither row directly, so only the aggregate can count them.
      expect(result.held).toStrictEqual([{ count: 2 }]);
      expect(result.counts).toStrictEqual([
        { status: 'queued', retention_state: 'none', count: 2, unobserved_running: 0 },
      ]);
    } finally {
      await admin.execute(sql`UPDATE malm.attempts
        SET controller_id = NULL, controller_epoch = 0, lease_expires_at = NULL
        WHERE execution_id IN (${held[0]}::uuid, ${held[1]}::uuid)`);
    }
  });

  test('preparation cleanup candidates are named across organizations', async () => {
    const executions = [id(105), id(205)];
    await admin.execute(sql`UPDATE malm.executions SET status = 'completed'
      WHERE id IN (${executions[0]}::uuid, ${executions[1]}::uuid)`);
    await admin.execute(sql`UPDATE malm.execution_states
      SET prepared_image = '{}'::jsonb, result_head = '{}'::jsonb, action = '{"state":"finished"}'::jsonb
      WHERE execution_id IN (${executions[0]}::uuid, ${executions[1]}::uuid)`);
    await admin.execute(sql`UPDATE malm.attempts SET released_at = clock_timestamp()
      WHERE execution_id IN (${executions[0]}::uuid, ${executions[1]}::uuid)`);
    try {
      const rows = await admin.transaction(async (tx) => {
        await tx.execute(sql.raw('SET LOCAL ROLE malm_controller'));
        return (
          await tx.execute(
            sql`SELECT * FROM malm.pending_controller_cleanup_executions(NULL, 8) ORDER BY execution_id`,
          )
        ).rows;
      });
      expect(rows).toStrictEqual([
        { org_id: organizationA.org, execution_id: executions[0], evaluation_id: id(102) },
        { org_id: organizationB.org, execution_id: executions[1], evaluation_id: id(202) },
      ]);
    } finally {
      await admin.execute(sql`UPDATE malm.executions SET status = 'queued'
        WHERE id IN (${executions[0]}::uuid, ${executions[1]}::uuid)`);
      await admin.execute(sql`UPDATE malm.execution_states
        SET prepared_image = NULL, result_head = NULL, action = NULL
        WHERE execution_id IN (${executions[0]}::uuid, ${executions[1]}::uuid)`);
      await admin.execute(sql`UPDATE malm.attempts SET released_at = NULL
        WHERE execution_id IN (${executions[0]}::uuid, ${executions[1]}::uuid)`);
    }
  });

  test('recovery discovery pages across organizations without skipping the later tenant', async () => {
    const controllerId = id(501);
    // Organization A owns the higher execution ids; organization B owns the lowest.
    // Ordering by organization instead of the cursor would consume A's page and
    // then filter B out on the next page.
    const seed = (org: string, evaluation: string, from: number, count: number) => [
      sql`INSERT INTO malm.executions
        (id, org_id, evaluation_id, config, selection, status, created_by_kind, created_by_id)
        SELECT ('9b000000-0000-4000-8000-' || lpad((series)::text, 12, '0'))::uuid,
          ${org}::uuid, ${evaluation}::uuid, ${configJson}::jsonb,
          ${executionSelectionJson}::jsonb, 'running', 'api-key', 'key_baseline'
        FROM generate_series(${from}::int, ${from + count - 1}::int) AS series`,
      sql`INSERT INTO malm.attempts
        (execution_id, trial_id, attempt, org_id, request_id, request_sha256, scenario_index,
          agent_index, repetition, status, controller_id, controller_epoch, lease_expires_at,
          model_budget)
        SELECT ('9b000000-0000-4000-8000-' || lpad((series)::text, 12, '0'))::uuid,
          's0-a0-r1', 1, ${org}::uuid, '9c000000-0000-4000-8000-000000000001'::uuid,
          ${'a'.repeat(64)}, 0, 0, 1, 'running', ${controllerId}::uuid, 1,
          clock_timestamp() + interval '1 hour', ${modelBudgetJson}::jsonb
        FROM generate_series(${from}::int, ${from + count - 1}::int) AS series`,
    ];
    for (const statement of [
      ...seed(organizationB.org, id(202), 300, 1),
      ...seed(organizationA.org, id(102), 400, 33),
    ]) {
      await admin.execute(statement);
    }
    try {
      const first = await admin.transaction(async (tx) => {
        await tx.execute(sql.raw('SET LOCAL ROLE malm_controller'));
        return (
          await tx.execute(
            sql`SELECT * FROM malm.pending_controller_recovery_executions(
              ${controllerId}::uuid, NULL, NULL, NULL, 32)`,
          )
        ).rows;
      });
      expect(first).toHaveLength(32);
      const last = first.at(-1);
      const second = await admin.transaction(async (tx) => {
        await tx.execute(sql.raw('SET LOCAL ROLE malm_controller'));
        return (
          await tx.execute(
            sql`SELECT * FROM malm.pending_controller_recovery_executions(
              ${controllerId}::uuid, ${String(last?.['execution_id'])}::uuid, 's0-a0-r1', 1, 32)`,
          )
        ).rows;
      });
      const discovered = [...first, ...second];
      expect({
        unique: new Set(discovered.map((row) => row['execution_id'])).size,
        organizations: new Set(discovered.map((row) => row['org_id'])),
      }).toStrictEqual({
        unique: 34,
        organizations: new Set([organizationA.org, organizationB.org]),
      });
    } finally {
      await admin.execute(sql`DELETE FROM malm.executions
        WHERE org_id IN (${organizationA.org}::uuid, ${organizationB.org}::uuid)
          AND (id::text LIKE '9b000000-0000-4000-8000-%')`);
    }
  });

  test('fails closed without an organization and allows auth insertion and operator status updates', async () => {
    const unset = await api.execute(sql`SELECT * FROM malm.executions`).then(
      () => null,
      (error: unknown) => error,
    );
    expect(unset).toBeInstanceOf(Error);

    const authOrg = id(3);
    await admin.execute(sql`INSERT INTO auth.organization (id, name, slug, created_at)
      VALUES (${authOrg}::uuid, 'Auth insert', 'auth-insert', now())`);
    await admin.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE malm_auth`);
      await tx.execute(sql`INSERT INTO malm.organizations (id) VALUES (${authOrg}::uuid)`);
      expect(
        (await tx.execute(sql`SELECT id FROM malm.organizations WHERE id = ${authOrg}::uuid`)).rows,
      ).toStrictEqual([{ id: authOrg }]);
    });

    await admin.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE malm_operator`);
      await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
      await tx.execute(
        sql`UPDATE malm.organizations SET status = 'suspended' WHERE id = ${organizationA.org}::uuid`,
      );
    });
  });
});
