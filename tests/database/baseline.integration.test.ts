import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, test } from 'vitest';
import { type Database } from '../../apps/api/src/database/connection.ts';
import { organizationRowSchema, postgresErrorSchema } from './baseline.integration.schema.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  apiTenantTables,
  id,
  organizationA,
  organizationB,
  useBaselineDatabase,
} from './baseline.fixture.ts';

describe.skipIf(!dbUrl)('the fresh baseline on an isolated PostgreSQL 18', () => {
  const database = useBaselineDatabase();
  let admin: Database;
  let api: Database;
  let rolePools: Map<string, Database>;
  beforeAll(() => {
    expect.assert(database.admin && database.api);
    admin = database.admin;
    api = database.api;
    rolePools = database.rolePools;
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
        has_column_privilege('malm_api', 'malm.trial_actions', 'state', 'UPDATE') AS api_trial_action_state_update,
        has_column_privilege('malm_api', 'malm.analyses', 'cancel_requested_at', 'UPDATE') AS api_analysis_cancel_update,
        has_column_privilege('malm_controller', 'malm.executions', 'status', 'UPDATE') AS controller_execution_status_update,
        has_column_privilege('malm_controller', 'malm.executions', 'materialized_count', 'UPDATE') AS controller_execution_materialized_count_update,
        has_column_privilege('malm_controller', 'malm.attempts', 'status', 'UPDATE') AS controller_attempt_status_update,
        has_column_privilege('malm_controller', 'malm.trial_actions', 'state', 'UPDATE') AS controller_trial_action_state_update,
        has_column_privilege('malm_controller', 'malm.analyses', 'status', 'UPDATE') AS controller_analysis_status_update,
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
        api_trial_action_state_update: true,
        api_analysis_cancel_update: true,
        controller_execution_status_update: true,
        controller_execution_materialized_count_update: true,
        controller_attempt_status_update: true,
        controller_trial_action_state_update: true,
        controller_analysis_status_update: true,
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
});
