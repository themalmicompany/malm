import { describe, expect, test } from 'vitest';
// Registers the host mocks, so it loads before any controller module.
import './controller-capture.host.fixture.ts';
import { sql } from 'drizzle-orm';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { executionSchema } from '@malm/eval-contracts';
import { holdTrialFinalization } from '../../apps/api/src/evals/executions/controller/ownership-release.ts';
import { releaseCapturedTrial } from '../../apps/api/src/evals/executions/controller/capture/plans-release.ts';
import { kubernetesProofRecord } from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { useCaptureSuite } from './controller-capture.suite.fixture.ts';
import { captureRow } from './controller-capture.expect.fixture.ts';
import { bucket, org } from './controller-capture.constants.fixture.ts';

describe.skipIf(!dbUrl)('controller capture of a cancelled or lost trial', () => {
  const { suite, seed, capture } = useCaptureSuite();

  test('HTTP cancel stops a running trial and exposes the released execution as cancelled', async () => {
    expect.assert(suite.url);
    const apiUrl = new URL(suite.url);
    apiUrl.username = 'malm_api';
    apiUrl.password = 'capture-api-integration-fixture';
    await suite.admin.execute(
      sql`ALTER ROLE malm_api LOGIN PASSWORD 'capture-api-integration-fixture'`,
    );
    const api = openDatabase(apiUrl.toString());
    suite.connections.push(api);
    const apiKey = 'malm_capture-fixture-key';
    const servers = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      storage: { store: suite.store, bucket },
      verifyBuiltInApiKey: (secret) =>
        secret === apiKey
          ? Promise.resolve({ actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org })
          : Promise.reject(new Error('Unknown fixture key.')),
    });
    try {
      const origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });
      const request = async (execution: string, method: 'GET' | 'POST' = 'GET') => {
        const path = `/v1/orgs/${org}/executions/${execution}`;
        const response = await fetch(origin + path + (method === 'POST' ? '/cancel' : ''), {
          method,
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(5000),
        });
        const body = await response.text();
        expect(response.status, body).toBe(200);
        return executionSchema.parse(JSON.parse(body));
      };
      const { scope, identity } = await seed(async (execution) => {
        const running = await request(execution);
        expect(running.status).toBe('running');
        expect(running.cancel_requested_at).toBeNull();
        expect(running.progress).toMatchObject({ total: 1, running: 1, cancelled: 0 });

        const stopping = await request(execution, 'POST');
        expect(stopping.status).toBe('stopping');
        expect(stopping.cancel_requested_at).toBeTruthy();
      });

      const applied = await capture(scope);
      expect.assert(applied.sha256);
      expect((await request(scope.execution_id)).status).toBe('stopping');
      const released = await releaseCapturedTrial(
        suite.controller,
        scope,
        kubernetesProofRecord({
          identity,
          acknowledgement_sha256: applied.sha256,
          workspace_absent: true,
          observed_at: new Date().toISOString(),
        }),
      );
      expect(released.capture.release_proof).toMatchObject({
        detail: { identity, workspace_absent: true },
      });

      const cancelled = await request(scope.execution_id);
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.progress).toMatchObject({ total: 1, running: 0, cancelled: 1, retained: 0 });
      expect(await captureRow(suite, scope)).toStrictEqual({
        capture: released.capture,
        status: 'cancelled',
        retention_state: 'released',
        checkpoint: applied.verified,
      });
    } finally {
      await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
      await servers.telemetry.shutdown();
    }
  });

  test.each([
    { cancelRequested: true, expected: 'cancelled' },
    { cancelRequested: false, expected: 'unknown' },
  ])(
    'a lost runtime ends $expected when cancel requested is $cancelRequested',
    async ({ cancelRequested, expected }) => {
      const { scope, identity } = await seed();
      if (cancelRequested) {
        await suite.admin.execute(
          sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp() WHERE org_id=${org} AND id=${scope.execution_id}`,
        );
      }
      // The runtime is lost: the attempt is held as interrupted before its capture applies.
      await suite.admin.execute(
        sql`UPDATE malm.attempts SET failure=NULL,status='running' WHERE org_id=${org} AND execution_id=${scope.execution_id}`,
      );
      await holdTrialFinalization(suite.controller, scope, {
        proof: kubernetesProofRecord({
          identity,
          node_runtime_absent: true,
          observed_at: new Date().toISOString(),
        }),
        uncertain: true,
      });
      const applied = await capture(scope);
      expect.assert(applied.sha256);
      await releaseCapturedTrial(
        suite.controller,
        scope,
        kubernetesProofRecord({
          identity,
          acknowledgement_sha256: applied.sha256,
          workspace_absent: true,
          observed_at: new Date().toISOString(),
        }),
      );
      expect((await captureRow(suite, scope)).status).toBe(expected);
    },
  );
});
