import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, test } from 'vitest';
import { type Database, type Transaction } from '../../apps/api/src/database/connection.ts';
import { beginModelCall } from '../../apps/api/src/evals/model-gateway/metering.ts';
import { modelPriceSyncs } from '../../apps/api/src/evals/database/tables/model-prices.ts';
import { postgresErrorSchema } from './baseline.integration.schema.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  checkpointJson,
  configJson,
  executionSelectionJson,
  id,
  organizationA,
  organizationB,
  useBaselineDatabase,
} from './baseline.fixture.ts';

describe.skipIf(!dbUrl)('role access on the fresh baseline', () => {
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

  test('scopes controller and gateway access and denies secrets to the gateway and operator', async () => {
    const asRole = <T>(role: string, operation: (tx: Transaction) => Promise<T>): Promise<T> =>
      admin.transaction(async (tx) => {
        await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
        return operation(tx);
      });

    const controllerSecrets = await asRole('malm_controller', async (tx) => {
      await tx.execute(sql`SELECT set_config('malm.org_id', ${organizationA.org}, true)`);
      return tx.execute(sql`SELECT name FROM malm.secrets ORDER BY name`);
    });
    // Migration 0007 lets the controller read active OAuth rows; disabled rows stay hidden.
    expect(controllerSecrets.rows).toStrictEqual([{ name: 'oauth' }, { name: 'openai' }]);

    for (const role of ['malm_gateway', 'malm_operator']) {
      const privilege = await admin.execute(
        sql`SELECT has_table_privilege(${role}, 'malm.secrets', 'SELECT') AS allowed`,
      );
      expect(privilege.rows).toStrictEqual([{ allowed: false }]);
      const error = await asRole(role, (tx) => tx.execute(sql`SELECT * FROM malm.secrets`)).then(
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
    const seed = ({
      org,
      evaluation,
      from,
      count,
    }: {
      org: string;
      evaluation: string;
      from: number;
      count: number;
    }) => [
      sql`INSERT INTO malm.executions
        (id, org_id, evaluation_id, config, selection, status, created_by_kind, created_by_id)
        SELECT ('9b000000-0000-4000-8000-' || lpad((series)::text, 12, '0'))::uuid,
          ${org}::uuid, ${evaluation}::uuid, ${configJson}::jsonb,
          ${executionSelectionJson}::jsonb, 'running', 'api-key', 'key_baseline'
        FROM generate_series(${from}::int, ${from + count - 1}::int) AS series`,
      sql`INSERT INTO malm.attempts
        (execution_id, trial_id, attempt, org_id, request_id, request_sha256, scenario_index,
          agent_index, repetition, status, controller_id, controller_epoch, lease_expires_at)
        SELECT ('9b000000-0000-4000-8000-' || lpad((series)::text, 12, '0'))::uuid,
          's0-a0-r1', 1, ${org}::uuid, '9c000000-0000-4000-8000-000000000001'::uuid,
          ${'a'.repeat(64)}, 0, 0, 1, 'running', ${controllerId}::uuid, 1,
          clock_timestamp() + interval '1 hour'
        FROM generate_series(${from}::int, ${from + count - 1}::int) AS series`,
    ];
    for (const statement of [
      ...seed({ org: organizationB.org, evaluation: id(202), from: 300, count: 1 }),
      ...seed({ org: organizationA.org, evaluation: id(102), from: 400, count: 33 }),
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
