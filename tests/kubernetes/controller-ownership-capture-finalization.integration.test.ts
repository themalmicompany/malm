import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { holdTrialFinalization } from '../../apps/api/src/evals/executions/controller/ownership-release.ts';
import { applyTrialCapture } from '../../apps/api/src/evals/executions/controller/capture/plans-apply.ts';
import { releaseCapturedTrial } from '../../apps/api/src/evals/executions/controller/capture/plans-release.ts';
import {
  acknowledgeTrialReleaseReceipt,
  readTrialReleaseReceipt,
} from '../../apps/api/src/evals/executions/controller/capture/receipts.ts';
import { kubernetesProofRecord } from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import type { ControllerScope } from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';

import { useControllerDatabase, admin, controller } from './controller-ownership.fixture.ts';
import {
  appliedCapture,
  startedTrial,
  stopProof,
  uploadCapture,
} from './controller-ownership-capture-release.fixture.ts';

/** Asserts the held attempt carries the interruption proof and returns its stored bytes. */
const expectRecordedInterruption = (
  recorded: Record<string, unknown> | undefined,
  expected: { scope: ControllerScope; stop: ReturnType<typeof stopProof> },
) => {
  expect(recorded?.['safe_failure']).toStrictEqual({
    protocol: 'controller_interrupted_runtime_v1',
    scope: expected.scope,
    proof: expected.stop,
  });
  expect(recorded?.['status']).toBe('finalizing');
  expect(recorded?.['execution_status']).toBe('finalizing');
  const bytes = recorded?.['bytes'];
  expect.assert(bytes);
  return bytes;
};

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: capture release',
  () => {
    useControllerDatabase();

    test('release refuses another identity or acknowledgement and acknowledges its receipt once', async () => {
      const { scope, identity, hash } = await appliedCapture();
      const release = {
        identity,
        acknowledgement_sha256: hash,
        workspace_absent: true as const,
        observed_at: new Date(Date.now() - 1000).toISOString(),
      };
      const proof = kubernetesProofRecord(release);
      const releaseState = async () =>
        (
          await admin.execute(
            sql`SELECT retention_state,released_at IS NOT NULL AS released,capture->'release_proof' AS proof,capture->>'release_receipt_pending' AS pending FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows;
      const unreleased = [
        { retention_state: 'captured', released: false, proof: null, pending: null },
      ];
      expect(await releaseState()).toStrictEqual(unreleased);
      await expect(
        releaseCapturedTrial(
          controller,
          scope,
          kubernetesProofRecord({ ...release, identity: { ...identity, uid: randomUUID() } }),
        ),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      await expect(
        releaseCapturedTrial(
          controller,
          scope,
          kubernetesProofRecord({ ...release, acknowledgement_sha256: 'f'.repeat(64) }),
        ),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      expect(await releaseState()).toStrictEqual(unreleased);

      const released = await releaseCapturedTrial(controller, scope, proof);
      expect(released.status).toBe('completed');
      expect(released.capture.release_proof).toStrictEqual(proof);
      expect(released.capture.release_receipt_pending).toBe(true);
      expect(released.capture.reserved_bytes).toBe(0);
      expect(released.capture.reserved_operations).toBe(0);
      expect(await releaseState()).toStrictEqual([
        { retention_state: 'released', released: true, proof, pending: 'true' },
      ]);
      await expect(releaseCapturedTrial(controller, scope, proof)).rejects.toMatchObject({
        code: 'TRIAL_SCOPE_STALE',
      });

      const receipt = await readTrialReleaseReceipt(controller, scope);
      expect.assert(receipt);
      expect(receipt.proof).toStrictEqual(proof);
      expect(receipt.status).toBe('completed');
      expect(receipt.capture.state).toBe('applied');
      expect(receipt.capture.release_receipt_pending).toBe(true);

      const versions = async () =>
        (
          await admin.execute(
            sql`SELECT xmin::text AS version,capture->>'release_receipt_pending' AS pending FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0];
      const pending = await versions();
      expect(pending?.['pending']).toBe('true');
      await acknowledgeTrialReleaseReceipt(controller, scope);
      const acknowledged = await versions();
      expect(acknowledged?.['pending']).toBe('false');
      expect(acknowledged?.['version']).not.toBe(pending?.['version']);
      await acknowledgeTrialReleaseReceipt(controller, scope);
      expect(await versions()).toStrictEqual(acknowledged);
      expect(await releaseState()).toStrictEqual([
        { retention_state: 'released', released: true, proof, pending: 'false' },
      ]);
    });

    test('an uncertain finalization records the interruption once while another execution progresses', async () => {
      const { scope, launch, identity } = await startedTrial();
      const stop = stopProof(identity);
      await holdTrialFinalization(controller, scope, { proof: stop, uncertain: true });
      const interruption = async () =>
        (
          await admin.execute(
            sql`SELECT failure AS safe_failure,failure::text AS bytes,status,(SELECT status FROM malm.executions WHERE id=${scope.execution_id}) AS execution_status FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0];
      const bytes = expectRecordedInterruption(await interruption(), { scope, stop });
      const retried = { ...stop, observed_at: new Date(Date.now() - 1000).toISOString() };
      await holdTrialFinalization(controller, scope, { proof: retried, uncertain: true });
      expect((await interruption())?.['bytes']).toBe(bytes);

      // An independent execution keeps progressing while this attempt is held as interrupted.
      const other = await appliedCapture();
      expect(other.scope.execution_id).not.toBe(scope.execution_id);
      const held = await interruption();
      expect(held?.['bytes']).toBe(bytes);
      expect(held?.['status']).toBe('finalizing');

      const captured = await uploadCapture({ scope, launch, identity }, retried);
      const applied = await applyTrialCapture(controller, scope, captured.hash);
      expect(applied.state).toBe('applied');
      const finished = await interruption();
      expect(finished?.['status']).toBe('unknown');
      expect(finished?.['execution_status']).toBe('finalizing');
      expect(finished?.['bytes']).toBe(bytes);
    });

    test('a captured task failure never replaces an earlier interruption cause', async () => {
      const { scope, launch, identity } = await startedTrial();
      const stop = stopProof(identity);
      await holdTrialFinalization(controller, scope, { proof: stop, uncertain: true });
      const interruption = async () =>
        (
          await admin.execute(
            sql`SELECT failure AS safe_failure,status FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0];
      const recorded = await interruption();
      expect(recorded?.['safe_failure']).toStrictEqual({
        protocol: 'controller_interrupted_runtime_v1',
        scope,
        proof: stop,
      });
      const captured = await uploadCapture({ scope, launch, identity }, stop, {
        status: 'failed',
        failure: {
          code: 'TRIAL_TASK_EXECUTION_FAILED',
          message: 'NetworkConnectionError: stderr: connect ECONNREFUSED',
          next: 'Inspect the retained task evidence for this trial, then retry the execution.',
        },
      });
      const applied = await applyTrialCapture(controller, scope, captured.hash);
      expect(applied.state).toBe('applied');
      const finished = await interruption();
      expect(finished?.['status']).toBe('unknown');
      expect(finished?.['safe_failure']).toStrictEqual(recorded?.['safe_failure']);
    });
  },
);
