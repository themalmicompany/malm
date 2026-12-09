import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { config } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { parseJson } from '@malm/contracts';
import { modelBudgetSchema } from '../../apps/api/src/evals/model-gateway/gateway.schema.ts';
import { modelTestRedisControlSchema } from './fixtures/fixture.schema.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';

import {
  admin,
  model,
  redis,
  org,
  execute,
  persistRedis,
  received,
  call,
  budget,
  waitSettled,
  holdProvider,
  redisUrl,
  useModelGateway,
} from './model-gateway.fixture.ts';
import { seed } from './model-gateway.seed.fixture.ts';

describe.skipIf(!dbUrl || !redisUrl)(
  'real controller gateway, SQL, Redis and TLS: streams and restarts',
  () => {
    useModelGateway();

    test('organization status alone gates model gateway use without a watcher freshness write', async () => {
      const allowed = await seed();
      expect(await call(allowed.nonce, 'active before suspension')).toStrictEqual({
        status: 200,
        body: '{"id":"finite-response","output":[]}',
      });
      await waitSettled(allowed.scope.execution_id);
      const blocked = await seed();
      await admin.execute(sql`UPDATE malm.organizations SET status='suspended' WHERE id=${org}`);
      expect((await call(blocked.nonce, 'suspended')).status).toBe(403);
      await admin.execute(sql`UPDATE malm.organizations SET status='active' WHERE id=${org}`);
      const resumed = await seed();
      expect(await call(resumed.nonce, 'active after resumption')).toStrictEqual({
        status: 200,
        body: '{"id":"finite-response","output":[]}',
      });
      await waitSettled(resumed.scope.execution_id);
    });
    test('streams, replay, cancellation, disconnect, restore and Redis restart fail closed', async () => {
      const before = received;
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
      const first = await seed();
      const baseline = await budget(first.scope.execution_id);
      expect(await call(first.nonce, 'one')).toStrictEqual({
        status: 200,
        body: '{"id":"finite-response","output":[]}',
      });
      const settled = await waitSettled(first.scope.execution_id);
      expect(received - before).toBe(1);
      expect((await call(first.nonce, 'one')).status).toBe(403);
      expect(await budget(first.scope.execution_id)).toStrictEqual(settled);
      expect(await call(first.nonce, 'two')).toStrictEqual({
        status: 200,
        body: '{"id":"finite-response","output":[]}',
      });
      await waitSettled(first.scope.execution_id);
      expect((await call(first.nonce, 'one')).status).toBe(503);
      expect(received - before).toBe(2);
      await admin.execute(
        sql`UPDATE malm.attempts SET model_budget=${JSON.stringify(baseline)}::jsonb WHERE execution_id=${first.scope.execution_id}`,
      );
      expect((await call(first.nonce, 'after-restore')).status).toBe(503);
      expect(received - before).toBe(2);
      const cancelled = await seed();
      await admin.execute(
        sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp() WHERE id=${cancelled.scope.execution_id}`,
      );
      expect((await call(cancelled.nonce, 'cancelled')).status).toBe(403);
      const disconnected = await seed();
      expect((await call(disconnected.nonce, 'disconnect', true)).status).toBe(200);
      const uncertain = await waitSettled(disconnected.scope.execution_id, true);
      expect((await call(disconnected.nonce, 'disconnect')).status).toBe(503);
      expect(await budget(disconnected.scope.execution_id)).toStrictEqual(uncertain);
      expect(received - before).toBe(3);
      const restart = await seed();
      expect((await call(restart.nonce, 'before-restart')).status).toBe(200);
      const beforeRestart = await waitSettled(restart.scope.execution_id);
      const control = modelTestRedisControlSchema.parse(
        parseJson(process.env['MALM_TEST_REDIS_CONTROL'] ?? '{}'),
      );
      const remote = 'ssh_config' in control;
      const docker = (args: string[]) =>
        remote
          ? execute('ssh', [
              '-F',
              control.ssh_config,
              control.host,
              'sudo',
              '-H',
              '--',
              'docker',
              ...args,
            ])
          : execute('docker', args);
      const format = '{{.Id}} {{index .Config.Labels "malm.owner"}}';
      // The remote shell splits the format, so it needs quoting there.
      const checked = await docker([
        'inspect',
        '--format',
        remote ? `'${format}'` : format,
        control.name,
      ]);
      expect(checked.stdout.trim()).toBe(control.id + ' ' + control.owner);
      const racing = await seed();
      const releaseLock = Promise.withResolvers<undefined>();
      const lockReady = Promise.withResolvers<undefined>();
      const holding = admin.transaction(async (transaction) => {
        await transaction.execute(
          sql`SELECT id FROM malm.organizations WHERE id=${org} FOR UPDATE`,
        );
        lockReady.resolve(undefined);
        await releaseLock.promise;
      });
      await lockReady.promise;
      const racingRequest = call(racing.nonce, 'restart-during-pending-allocation');
      const waiting = async () =>
        (
          await admin.execute(
            sql`SELECT pid FROM pg_stat_activity WHERE usename='malm_gateway' AND wait_event_type='Lock' AND query LIKE 'SELECT id FROM malm.organizations%'`,
          )
        ).rows.length === 1;
      try {
        for (let attempt = 0; attempt < 100 && !(await waiting()); attempt++) {
          await delay(10);
        }
        expect(await waiting()).toBe(true);
        redis.disconnect();
        await docker(['restart', '--time=10', control.name]);
        let connected = false;
        for (let attempt = 0; attempt < 50; attempt++) {
          try {
            await redis.connect();
            await redis.ping();
            await persistRedis();
            connected = true;
            break;
          } catch {
            redis.disconnect();
            await delay(100);
          }
        }
        expect(connected).toBe(true);
        expect(await waiting()).toBe(true);
      } finally {
        releaseLock.resolve(undefined);
        await holding;
      }
      expect((await racingRequest).status).toBe(503);
      expect(received - before).toBe(4);
      expect((await call(restart.nonce, 'after-restart')).status).toBe(503);
      expect(await budget(restart.scope.execution_id)).toStrictEqual(beforeRestart);
      expect(received - before).toBe(4);
      const pending = modelBudgetSchema.parse(baseline);
      expect.assert(pending.allocation);
      await redis.unlink('malm:model:allocation:' + pending.allocation.id);
      expect((await call(first.nonce, 'after-combined-restore')).status).toBe(503);
      expect(await redis.exists('malm:model:allocation:' + pending.allocation.id)).toBe(0);
      expect(await budget(first.scope.execution_id)).toStrictEqual(baseline);
      expect(received - before).toBe(4);
      await delay(2100);
      const freshOrg = randomUUID(),
        freshEvaluation = randomUUID();
      await enrollOrganization(admin, freshOrg, 'Fresh post-restart fixture');
      await admin.execute(
        sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id) VALUES (${freshEvaluation},${freshOrg},${JSON.stringify({ ...config, evaluation_id: freshEvaluation })}::jsonb,'api-key','fixture-key')`,
      );
      const fresh = await seed(freshOrg, freshEvaluation);
      expect((await call(fresh.nonce, 'new-grant-after-restart')).status).toBe(200);
      await waitSettled(fresh.scope.execution_id);
      expect(received - before).toBe(5);
      const evidence = process.env['MALM_MODEL_EVIDENCE'];
      expect.assert(evidence);
      await writeFile(
        evidence,
        JSON.stringify(
          {
            provider_requests: received - before,
            successful_requests: 4,
            disconnected_requests: 1,
            rejected_replays: 3,
            cancellation_denied: true,
            stale_database_restore_denied: true,
            redis_restart_denied: true,
            restart_between_freshness_check_and_allocation_denied: true,
            combined_pending_sql_restore_and_redis_loss_denied: true,
            fresh_post_restart_grant_allowed: true,
            retained_uncertain_budget: uncertain,
            actual_kubernetes_execution: false,
          },
          null,
          2,
        ) + '\n',
        { mode: 0o600, flag: 'wx' },
      );
    }, 60000);

    test('forwards distinct calls concurrently while rejecting a duplicate', async () => {
      const { nonce, scope } = await seed();
      const release = Promise.withResolvers<undefined>();
      holdProvider(release.promise);
      const baseline = received;
      const first = call(nonce, 'hold parallel response');
      try {
        await expect.poll(() => received).toBe(baseline + 1);
        expect((await call(nonce, 'hold parallel response')).status).toBe(403);
        expect((await call(nonce, 'second parallel response')).status).toBe(200);
        expect(received).toBe(baseline + 2);
      } finally {
        release.resolve(undefined);
        holdProvider(undefined);
        await first;
      }
      expect((await first).status).toBe(200);
      await waitSettled(scope.execution_id);
    });
    test('settles a completed Responses stream when the client closes before EOF', async () => {
      const { nonce, scope } = await seed();
      const baseline = received;
      const result = await call(nonce, 'terminal event before client close', true);
      expect(result.status).toBe(200);
      expect(result.body).toContain('response.completed');
      expect((await call(nonce, 'next response')).status).toBe(200);
      await waitSettled(scope.execution_id);
      expect((await call(nonce, 'next response')).status).toBe(403);
      expect(received - baseline).toBe(2);
    });
    test('keeps a disconnected Responses stream without a completion event fenced', async () => {
      const { nonce, scope } = await seed();
      const baseline = received;
      expect((await call(nonce, 'disconnect', true)).status).toBe(200);
      await waitSettled(scope.execution_id, true);
      expect((await call(nonce, 'next response')).status).toBe(503);
      expect(received - baseline).toBe(1);
    });
  },
);
