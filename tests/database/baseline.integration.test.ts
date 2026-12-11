import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, test } from 'vitest';
import type { Database } from '../../apps/api/src/database/connection.ts';
import { organizationRowSchema } from './baseline.integration.schema.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  apiTenantTables,
  baselinePath,
  freshBaseline,
  id,
  organizationA,
  organizationB,
} from './baseline.fixture.ts';

const run = promisify(execFile);
const apiRoot = fileURLToPath(new URL('../../apps/api/', import.meta.url));
const schemaEntry = fileURLToPath(
  new URL('../../apps/api/src/evals/database/tables/index.ts', import.meta.url),
);
/**
 * Migration 0003 drops these baseline tables and migration 0009 drops the model budget columns
 * and their indexes, so the current schema no longer generates them.
 */
const droppedTable = /"malm"\."(?:controller_fleets|node_holds)"|"[a-z_]+_model_allocation"/u;
const withoutDroppedTables = (sqlText: string) =>
  sqlText
    .split('--> statement-breakpoint\n')
    .filter((statement) => !droppedTable.test(statement))
    .join('--> statement-breakpoint\n')
    .replaceAll('\t"model_budget" jsonb NOT NULL,\n', '');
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
      // controller read OAuth Connections and store a refreshed token. 0010 adds two plan flags.
      const baselineForm = regenerated
        .replace("AND kind IN ('static', 'oauth2') AND status", "AND kind = 'static' AND status")
        .replace(/CREATE POLICY "connections_controller_refresh" [^\n]*\n/u, '')
        .replaceAll("current_setting('malm.org_id', true)", "current_setting('malm.org_id')")
        .replace('\t"capacity_wait" jsonb,\n', '')
        .replace('\t"review_agents" jsonb DEFAULT \'[]\'::jsonb NOT NULL,\n', '')
        .replace('\t"reviewer_agent" jsonb NOT NULL,\n', '')
        .replaceAll(/\t"uses_(chatgpt_plan|plan_reviews)" boolean DEFAULT false NOT NULL,\n/gu, '');
      expect(baselineForm.trimEnd()).toBe(withoutDroppedTables(generatedSection(committed)));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!dbUrl)('the fresh baseline on an isolated PostgreSQL 18', () => {
  const baseline = freshBaseline();
  let admin: Database;
  let api: Database;

  beforeAll(() => {
    ({ admin, api } = baseline());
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
});
