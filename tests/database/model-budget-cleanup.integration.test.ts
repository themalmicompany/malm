import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { createModelBudgetCleanup } from '../../apps/api/src/evals/model-gateway/budget.ts';
import { dbUrl, openDisposablePostgres } from '../support/disposable-postgres.fixture.ts';

const prefix = 'malm:model:allocation:';
const releasable = '11111111-1111-4111-8111-111111111111';
const unreleased = '22222222-2222-4222-8222-222222222222';
const orgId = '33333333-3333-4333-8333-333333333333';
const budget = (id: string) => JSON.stringify({ calls: 1, tokens: 1, allocation: { id } });

describe.skipIf(!dbUrl)('model budget cleanup as the gateway role', () => {
  let database: Awaited<ReturnType<typeof openDisposablePostgres>>;

  beforeAll(async () => {
    database = await openDisposablePostgres('model-budget-cleanup');
    // Superuser seeding skips the foreign keys; only the cleanup query is under test.
    await database.admin.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      for (const [id, status, released] of [
        [releasable, 'completed', "now() - interval '1 day'"],
        [unreleased, 'running', 'NULL'],
      ] as const) {
        await tx.execute(
          sql`INSERT INTO malm.analyses (org_id, execution_id, request_id, request_sha256, source, reviewer_index, reviewer_agent, model_budget, status, released_at)
            VALUES (${orgId}, gen_random_uuid(), gen_random_uuid(), repeat('a', 64), '{}'::jsonb, 0, '{"kind":"claude","model":"claude-sonnet-5-5","auth":{"kind":"api-key","key_env":"ANTHROPIC_API_KEY"}}'::jsonb, ${budget(id)}::jsonb, ${status}, ${sql.raw(released)})`,
        );
      }
    });
  }, 60_000);
  afterAll(() => database.close());

  test('removes the counters of a released allocation across organizations and keeps the rest', async () => {
    const redis = new Redis({ lazyConnect: true });
    const unlink = vi.spyOn(redis, 'unlink').mockResolvedValue(1);
    vi.spyOn(redis, 'scan').mockResolvedValue([
      '0',
      [`${prefix}${releasable}`, `${prefix}${unreleased}`],
    ]);
    const gateway = await database.connect('malm_gateway');

    await createModelBudgetCleanup(gateway, redis)();

    expect(unlink.mock.calls).toStrictEqual([[`${prefix}${releasable}`]]);
  });
});
