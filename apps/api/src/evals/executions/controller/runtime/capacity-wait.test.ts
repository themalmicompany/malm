import { afterAll, expect, test } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { openDatabase } from '../../../../database/connection.ts';
import { controllerConfig } from '../config.fixture.ts';
import { recordCapacityWait, trialReservationMib } from './capacity.ts';

const target = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '10000000-0000-4000-8000-000000000002',
};
/** One connection pool, never connected: `transaction` runs on a recording client. */
const pool = openDatabase(controllerConfig().CONTROLLER_DATABASE_URL);

afterAll(async () => {
  await pool.$client.end();
});

test('a trial reserves its pod memory plus the runtime process', () => {
  expect(trialReservationMib).toBe(1792);
});

const recorded = async (limit: Parameters<typeof recordCapacityWait>[2]) => {
  const queries: { sql: string; params: unknown[] }[] = [];
  const dialect = new PgDialect();
  const client = {
    execute: (statement: Parameters<PgDialect['sqlToQuery']>[0]) => {
      queries.push(dialect.sqlToQuery(statement));
      return Promise.resolve({ rows: [] });
    },
  };
  Object.assign(pool, {
    transaction: (run: (value: typeof client) => Promise<unknown>) => run(client),
  });
  await recordCapacityWait(pool, target, limit);
  return queries;
};

test('records the binding limit and per-trial reservation on the execution, and clears it', async () => {
  const set = await recorded('memory');
  expect(set.at(-1)?.sql).toContain('UPDATE malm.execution_states SET capacity_wait=');
  expect(set.at(-1)?.params).toContain('{"limit":"memory","per_trial_mib":1792}');
  // The controller container's own limit binds at one compute trial's controller memory.
  expect((await recorded('controller_memory')).at(-1)?.params).toContain(
    '{"limit":"memory","per_trial_mib":96}',
  );
  expect((await recorded(null)).at(-1)?.params).toStrictEqual([
    null,
    target.org_id,
    target.execution_id,
    null,
  ]);
});
