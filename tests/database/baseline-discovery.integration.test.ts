import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, test } from 'vitest';
import type { Database } from '../../apps/api/src/database/connection.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  configJson,
  executionSelectionJson,
  freshBaseline,
  id,
  organizationA,
  organizationB,
} from './baseline.fixture.ts';

describe.skipIf(!dbUrl)('controller discovery on the fresh baseline', () => {
  const baseline = freshBaseline();
  let admin: Database;
  let api: Database;

  beforeAll(() => {
    ({ admin, api } = baseline());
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
