import { describe, expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';

import {
  admin,
  model,
  org,
  received,
  call,
  holdProvider,
  useModelGateway,
} from './model-gateway.fixture.ts';
import { seed } from './model-gateway.seed.fixture.ts';

const answered = { status: 200, body: '{"id":"finite-response","output":[]}' };

describe.skipIf(!dbUrl)('real controller gateway, SQL and TLS: calls and ownership', () => {
  useModelGateway();

  test('a trial is never stopped or refused for model spend', async () => {
    const { nonce } = await seed();
    const baseline = received;
    // A stream the client drops before its completion event used to fence every later call.
    expect((await call(nonce, 'disconnect', true)).status).toBe(200);
    // An agent may send the same body again, e.g. after a network retry.
    expect(await call(nonce, 'same request')).toStrictEqual(answered);
    expect(await call(nonce, 'same request')).toStrictEqual(answered);
    // More calls than the old 16-call allowance.
    for (let index = 0; index < 17; index++) {
      expect(await call(nonce, `call ${String(index)}`)).toStrictEqual(answered);
    }
    expect(received - baseline).toBe(20);
  });
  test('organization status alone gates model gateway use without a watcher freshness write', async () => {
    const allowed = await seed();
    expect(await call(allowed.nonce, 'active before suspension')).toStrictEqual(answered);
    const blocked = await seed();
    await admin.execute(sql`UPDATE malm.organizations SET status='suspended' WHERE id=${org}`);
    expect((await call(blocked.nonce, 'suspended')).status).toBe(403);
    await admin.execute(sql`UPDATE malm.organizations SET status='active' WHERE id=${org}`);
    const resumed = await seed();
    expect(await call(resumed.nonce, 'active after resumption')).toStrictEqual(answered);
  });
  test('the model role cannot change execution state and a cancelled execution is refused', async () => {
    for (const statement of [
      sql`UPDATE malm.attempts SET status='running'`,
      sql`UPDATE malm.execution_states SET action=action`,
      sql`DELETE FROM malm.model_grants`,
      sql`UPDATE malm.model_grants SET expires_at=clock_timestamp()`,
    ]) {
      await expect(
        model.transaction(async (transaction) => {
          await transaction.execute(sql`SELECT set_config('malm.org_id', ${org}, true)`);
          await transaction.execute(statement);
        }),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
    }
    const before = received;
    const cancelled = await seed();
    await admin.execute(
      sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp() WHERE id=${cancelled.scope.execution_id}`,
    );
    expect((await call(cancelled.nonce, 'cancelled')).status).toBe(403);
    expect(received).toBe(before);
  });
  test('forwards concurrent calls, including the same body twice', async () => {
    const { nonce } = await seed();
    const release = Promise.withResolvers<undefined>();
    holdProvider(release.promise);
    const baseline = received;
    const first = call(nonce, 'hold parallel response');
    const second = call(nonce, 'hold parallel response');
    try {
      await expect.poll(() => received).toBe(baseline + 2);
      expect(await call(nonce, 'third parallel response')).toStrictEqual(answered);
    } finally {
      release.resolve(undefined);
      holdProvider(undefined);
    }
    expect(await first).toStrictEqual(answered);
    expect(await second).toStrictEqual(answered);
    expect(received).toBe(baseline + 3);
  });
});
