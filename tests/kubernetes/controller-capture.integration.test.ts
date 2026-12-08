import { describe, expect, test } from 'vitest';
// Registers the host mocks, so it loads before any controller module.
import { host } from './controller-capture.host.fixture.ts';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { ObjectStoreError } from '@malm/contracts';
import {
  controllerTrialExecutionFailureSchema,
  nativeCheckpointLimits,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import {
  finishTrialCaptureVerification,
  reserveTrialCaptureVerification,
} from '../../apps/api/src/evals/executions/controller/capture/plans.ts';
import {
  boundCaptureFailures,
  captureFailureLimit,
} from '../../apps/api/src/evals/executions/controller/capture/failure.ts';
import { CaptureWaitingError } from '../../apps/api/src/evals/executions/controller/runtime/compute-capture.ts';
import { trialCaptureStateSchema } from '../../apps/api/src/evals/executions/controller/capture/trial-capture.schema.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { useCaptureSuite } from './controller-capture.suite.fixture.ts';
import {
  appliedCapture,
  captureRow,
  expectTransfers,
  expectedCapture,
  expireCaptureTransfer,
  uploadingCapture,
} from './controller-capture.expect.fixture.ts';
import { trialId } from './controller-capture.constants.fixture.ts';

describe.skipIf(!dbUrl)('controller capture from files to object storage', () => {
  const { suite, seed, capture } = useCaptureSuite();
  const captureLoop = () => ({
    config: suite.config,
    pool: suite.controller,
    shutdown: new AbortController(),
    captureFailures: new Map<string, number>(),
    report: () => Promise.resolve(),
  });
  const attemptFailure = async (scope: ControllerScope) =>
    (
      await suite.admin.execute(
        sql`SELECT status,retention_state,failure,released_at IS NOT NULL AS released FROM malm.attempts WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
      )
    ).rows[0];

  test('collects, verifies, uploads and applies one sealed trial capture', async () => {
    const seeded = await seed();
    const scope = seeded.scope;
    const applied = await capture(scope);
    const expected = appliedCapture(seeded, {
      completed: applied.completed.map(({ index, transfer_id }) => ({ index, transfer_id })),
    });
    expect(applied).toStrictEqual(expected);
    expectTransfers(applied.completed);

    const row = {
      capture: expected,
      status: 'failed',
      retention_state: 'captured',
      checkpoint: expected.verified,
    };
    expect(await captureRow(suite, scope)).toStrictEqual(row);
    const fileBytes = expected.manifest.files.reduce((sum, file) => sum + file.bytes, 0);
    expect(
      (
        await suite.admin.execute(
          sql`SELECT uploaded_bytes AS worker_uploaded_bytes,upload_operations AS worker_upload_operations FROM malm.execution_states WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`,
        )
      ).rows,
    ).toStrictEqual([
      {
        worker_uploaded_bytes: String(fileBytes * 2 + nativeCheckpointLimits.metadata),
        // Each file reservation charges 2 operations, and verification charges 8 per file plus 130.
        worker_upload_operations:
          expected.manifest.files.length * 2 + 8 * expected.manifest.files.length + 130,
      },
    ]);
    expect(
      [...host.facts.keys()]
        // Compute placement facts live outside the attempt tree.
        .filter((path) => !path.startsWith(join(host.stateRoot, 'compute') + '/'))
        .map((path) => path.slice(join(host.stateRoot, 'runs', scope.execution_id).length + 1))
        .sort(),
    ).toStrictEqual([
      `${trialId}/1/capture-acknowledged.json`,
      `${trialId}/1/capture-collected.json`,
      `${trialId}/1/capture-requested.json`,
      `${trialId}/1/capture-verified.json`,
      `${trialId}/1/launch-intent.json`,
      `${trialId}/1/outcome.json`,
      `${trialId}/1/runtime-exit.json`,
      `${trialId}/1/runtime-requested.json`,
    ]);
    expect(host.download).toHaveBeenCalledTimes(1);

    // A retry of an applied capture is idempotent and adds no transfer or object.
    const retried = await capture(scope);
    expect(retried).toStrictEqual(expected);
    expect(await captureRow(suite, scope)).toStrictEqual(row);
    expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  });

  test('a trial with more than 128 files captures every file', async () => {
    const { scope, run } = await seed();
    host.evidence = Array.from({ length: 127 }, (_, index) => `evidence/${String(index)}.txt`);
    await mkdir(join(run, 'evidence'));
    await Promise.all(host.evidence.map((path) => writeFile(join(run, path), path)));

    const applied = await capture(scope);
    expect(applied.completed.map((entry) => entry.index).sort((a, b) => a - b)).toStrictEqual([
      ...Array(129).keys(),
    ]);
    const { status, retention_state } = await captureRow(suite, scope);
    expect({ status, retention_state }).toStrictEqual({
      status: 'failed',
      retention_state: 'captured',
    });
    // Each of the 129 files is its own reserved, uploaded and finished transfer.
  }, 180000);

  test('a capture that keeps failing ends the trial failed with its real cause', async () => {
    const { scope } = await seed();
    host.tamper = 'execution.json';
    const loop = captureLoop();
    for (let call = 1; call < captureFailureLimit; call++) {
      await expect(boundCaptureFailures(loop, scope, () => capture(scope))).rejects.toMatchObject({
        code: 'object_hash_mismatch',
      });
    }
    expect((await captureRow(suite, scope)).status).toBe('finalizing');

    expect(await boundCaptureFailures(loop, scope, () => capture(scope))).toBe(false);
    const row = await attemptFailure(scope);
    expect(row).toMatchObject({ status: 'failed', retention_state: 'lost', released: true });
    const failure = controllerTrialExecutionFailureSchema.parse(row?.['failure']);
    expect(failure.scope).toStrictEqual(scope);
    expect(failure.cause.code).toBe('TRIAL_CAPTURE_FAILED');
    expect(failure.cause.message).toContain(
      `could not be captured after ${String(captureFailureLimit)} attempts`,
    );
  });

  test('a schema violation fails the trial at once and a waiting capture pod never counts', async () => {
    const { scope } = await seed();
    const loop = captureLoop();
    for (let call = 0; call < captureFailureLimit * 2; call++) {
      await expect(
        boundCaptureFailures(loop, scope, () => Promise.reject(new CaptureWaitingError('waiting'))),
      ).rejects.toBeInstanceOf(CaptureWaitingError);
    }
    expect((await captureRow(suite, scope)).status).toBe('finalizing');

    expect(
      await boundCaptureFailures(loop, scope, () =>
        Promise.resolve().then(() => trialCaptureStateSchema.parse({})),
      ),
    ).toBe(false);
    expect(await attemptFailure(scope)).toMatchObject({ status: 'failed', released: true });
  });

  test('one changed byte fails the upload hash without applying or committing the checkpoint', async () => {
    const seeded = await seed();
    const { scope, run } = seeded;
    host.tamper = 'execution.json';

    let failure: unknown;
    try {
      await capture(scope);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ObjectStoreError);
    expect(failure).toMatchObject({ code: 'object_hash_mismatch' });

    expect(await captureRow(suite, scope)).toStrictEqual({
      capture: uploadingCapture(seeded, { completed: [], active: null }),
      status: 'finalizing',
      retention_state: 'held',
      checkpoint: null,
    });

    // The sealed inventory is repaired in place; the retry resumes the same plan.
    const sealed = join(
      host.stateRoot,
      'runs',
      scope.execution_id,
      trialId,
      '1',
      'capture',
      'sealed',
    );
    // Custody preserves the collector's read-only seal; the test reopens it only to tamper.
    expect((await stat(sealed)).mode & 0o777).toBe(0o500);
    await chmod(sealed, 0o700);
    await writeFile(
      join(sealed, 'files', 'execution.json'),
      await readFile(join(run, 'execution.json')),
    );
    host.tamper = undefined;
    const applied = await capture(scope);
    const expected = appliedCapture(seeded, {
      completed: applied.completed.map(({ index, transfer_id }) => ({ index, transfer_id })),
    });
    expect(applied).toStrictEqual(expected);
    expectTransfers(applied.completed);
    expect(await captureRow(suite, scope)).toStrictEqual({
      capture: expected,
      status: 'failed',
      retention_state: 'captured',
      checkpoint: expected.verified,
    });
  });

  test('an expired transfer cannot finish and the capture takes over without a partial apply', async () => {
    const seeded = await seed();
    const { scope } = seeded;
    host.storeFailure = '/trial-checkpoints/';

    await expect(capture(scope)).rejects.toMatchObject({ code: 'object_store_unavailable' });
    const interrupted = await captureRow(suite, scope);
    const completed = interrupted.capture.completed;
    const active = interrupted.capture.active;
    expect.assert(active);
    expect(active.kind).toBe('verify');
    const verifyTransfer = {
      id: active.id,
      kind: 'verify' as const,
      index: null,
      expires_at: active.expires_at,
    };
    expectTransfers(completed);
    expect(interrupted).toStrictEqual({
      capture: uploadingCapture(seeded, { completed, active: verifyTransfer }),
      status: 'finalizing',
      retention_state: 'held',
      checkpoint: null,
    });
    const expected = expectedCapture(seeded);

    await expireCaptureTransfer(suite, scope);
    const takeover = await reserveTrialCaptureVerification(suite.controller, scope, expected.hash);
    expect.assert(takeover);
    expect(takeover.transfer.id).not.toBe(active.id);
    const takeoverTransfer = {
      id: takeover.transfer.id,
      kind: 'verify' as const,
      index: null,
      expires_at: takeover.transfer.expires_at,
    };
    await expect(
      finishTrialCaptureVerification(
        suite.controller,
        scope,
        expected.hash,
        active.id,
        expected.reference,
      ),
    ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
    expect(await captureRow(suite, scope)).toStrictEqual({
      capture: uploadingCapture(seeded, { completed, active: takeoverTransfer }),
      status: 'finalizing',
      retention_state: 'held',
      checkpoint: null,
    });

    await expireCaptureTransfer(suite, scope);
    const applied = await capture(scope);
    // The takeover reuses the transfers that already finished before the interruption.
    const appliedExpected = appliedCapture(seeded, { completed });
    expect(applied).toStrictEqual(appliedExpected);
    expect(await captureRow(suite, scope)).toStrictEqual({
      capture: appliedExpected,
      status: 'failed',
      retention_state: 'captured',
      checkpoint: appliedExpected.verified,
    });
    expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  });
});
