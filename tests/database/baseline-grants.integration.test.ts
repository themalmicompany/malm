import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, test } from 'vitest';
import type { Database, Transaction } from '../../apps/api/src/database/connection.ts';
import { beginModelCall } from '../../apps/api/src/evals/model-gateway/metering.ts';
import { modelPriceSyncs } from '../../apps/api/src/evals/database/tables/model-prices.ts';
import { postgresErrorSchema } from './baseline.integration.schema.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  checkpointJson,
  freshBaseline,
  id,
  organizationA,
  organizationB,
} from './baseline.fixture.ts';

describe.skipIf(!dbUrl)('runtime role grants on the fresh baseline', () => {
  const baseline = freshBaseline();
  let admin: Database;
  let rolePools: Map<string, Database>;

  beforeAll(() => {
    ({ admin, rolePools } = baseline());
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
          kind, grade_id, request_sha256, native_checkpoint)
        VALUES (${id(105)}::uuid, ${id(120)}::uuid, 's0-a0-r1', ${organizationA.org}::uuid, 1,
          'grade', ${id(121)}::uuid, 'bad-hash', ${checkpointJson}::jsonb)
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
});
