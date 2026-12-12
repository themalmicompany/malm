import { describe, expect, test } from 'vitest';
// Registers the host mocks, so it loads before any controller module.
import { host } from './controller-capture.host.fixture.ts';
import { sql } from 'drizzle-orm';
import { releaseCapturedTrial } from '../../apps/api/src/evals/executions/controller/capture/plans-release.ts';
import { resumeControllerRelease } from '../../apps/api/src/evals/executions/controller/capture/release.ts';
import {
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { useCaptureSuite } from './controller-capture.suite.fixture.ts';
import { appliedCapture } from './controller-capture.expect.fixture.ts';

describe.skipIf(!dbUrl)('controller capture release receipt', () => {
  const { suite, seed, capture } = useCaptureSuite();

  test('release observes only a pending receipt and acknowledges after the observation', async () => {
    const seeded = await seed();
    const { scope, launch, identity, root } = seeded;
    const applied = await capture(scope);
    const expected = appliedCapture(seeded, {
      completed: applied.completed.map(({ index, transfer_id }) => ({ index, transfer_id })),
    });
    expect(applied).toStrictEqual(expected);
    const proof = kubernetesProofRecord({
      identity,
      acknowledgement_sha256: expected.sha256,
      workspace_absent: true,
      observed_at: new Date().toISOString(),
    });
    await releaseCapturedTrial(suite.controller, scope, proof);
    const released = { ...expected, release_proof: proof, release_receipt_pending: false };
    const pendingRelease = { ...released, release_receipt_pending: true };
    const releaseFacts = (base: string) =>
      [...host.facts.keys()]
        .filter((path) => path.startsWith(base + '/'))
        .map((path) => path.slice(base.length + 1))
        .filter((path) => /^(?:disk|capture)-released\.json$/u.test(path))
        .sort();
    const pending = async () =>
      (
        await suite.admin.execute(
          sql`SELECT capture->>'release_receipt_pending' AS pending,retention_state FROM malm.attempts WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
        )
      ).rows[0];
    expect(await pending()).toStrictEqual({ pending: 'true', retention_state: 'released' });
    expect(releaseFacts(root)).toStrictEqual([]);

    let observedFacts: string[] = [];
    host.observeAfterRelease.mockImplementationOnce(() => {
      // Both local release facts must be durable before the observation can run.
      observedFacts = releaseFacts(root);
      return Promise.reject(new Error('LINEAR_OBSERVATION_UNRESOLVED'));
    });
    const signal = new AbortController().signal;
    await expect(
      resumeControllerRelease(
        suite.config,
        { pool: suite.controller, store: suite.store, scope },
        signal,
      ),
    ).rejects.toThrow('LINEAR_OBSERVATION_UNRESOLVED');
    expect(observedFacts).toStrictEqual(['capture-released.json', 'disk-released.json']);
    expect(host.observeAfterRelease.mock.calls[0]).toStrictEqual([
      suite.config,
      suite.controller,
      {
        scope,
        released: {
          capture: pendingRelease,
          proof,
          sandbox: kubernetesSandboxRecord(identity, launch.intent_id),
          acknowledgementSha256: expected.sha256,
          status: 'failed',
        },
        directory: root,
        signal,
      },
    ]);
    expect(await pending()).toStrictEqual({ pending: 'true', retention_state: 'released' });
    expect(host.observeAfterRelease).toHaveBeenCalledTimes(1);

    expect(
      await resumeControllerRelease(
        suite.config,
        { pool: suite.controller, store: suite.store, scope },
        new AbortController().signal,
      ),
    ).toStrictEqual({ capture: released, status: 'failed' });
    expect(await pending()).toStrictEqual({ pending: 'false', retention_state: 'released' });
    expect(host.observeAfterRelease).toHaveBeenCalledTimes(2);

    host.observeAfterRelease.mockClear();
    const factsBefore = [...host.facts.entries()];
    expect(
      await resumeControllerRelease(
        suite.config,
        { pool: suite.controller, store: suite.store, scope },
        new AbortController().signal,
      ),
    ).toStrictEqual({ capture: released, status: 'failed' });
    expect(host.observeAfterRelease).not.toHaveBeenCalled();
    expect([...host.facts.entries()]).toStrictEqual(factsBefore);
    expect(await pending()).toStrictEqual({ pending: 'false', retention_state: 'released' });

    host.observeAfterRelease.mockClear();
    const other = await seed();
    expect(
      await resumeControllerRelease(
        suite.config,
        { pool: suite.controller, store: suite.store, scope: other.scope },
        new AbortController().signal,
      ),
    ).toBeNull();
    expect(host.observeAfterRelease).not.toHaveBeenCalled();
    expect(releaseFacts(other.root)).toStrictEqual([]);
  });
});
