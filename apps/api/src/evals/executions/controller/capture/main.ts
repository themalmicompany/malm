import { measureControllerPhase } from '../telemetry.ts';
import { join } from 'node:path';
import type { Database } from '../../../../database/connection.ts';
import type { ObjectStore } from '@malm/object-storage';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import {
  planTrialCapture,
  reserveTrialCaptureFile,
  finishTrialCaptureFile,
  reserveTrialCaptureVerification,
  finishTrialCaptureVerification,
} from './plans.ts';
import { applyTrialCapture } from './plans-apply.ts';
import { verifyTrialCapture, trialCaptureStaging } from './verify.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerLaunchFactSchema } from '../config.schema.ts';
import { controllerAttemptDirectory } from '../runtime.ts';
import { sandbox } from '../sandbox/adapter.ts';
import { optionalControllerFact, readControllerFact, saveControllerFact } from '../state.ts';
import { controllerVerifiedCaptureSchema } from './capture.schema.ts';
import { collectControllerCapture } from './collect.ts';
import { openCaptureFile } from './files.ts';
import { readCaptureOutcome } from './outcome.ts';
import { withControllerAttempt } from '../ownership.ts';
import { holdTrialFinalization } from '../ownership-release.ts';

type ControllerCapture = { pool: Database; store: ObjectStore; scope: ControllerScope };
type CaptureAttempt = ControllerCapture & {
  config: ExecutionControllerConfig;
  signal: AbortSignal;
  root: string;
  captured: Awaited<ReturnType<typeof collectControllerCapture>>;
};

const readStopProof = async ({ config, pool, scope, root }: CaptureAttempt) => {
  const outcome = await readCaptureOutcome(config, pool, scope);
  const launch = await readControllerFact(
    join(root, 'launch-intent.json'),
    controllerLaunchFactSchema,
  );
  if (
    canonicalJson(toJsonValue(launch.scope)).hash !== canonicalJson(toJsonValue(scope)).hash ||
    canonicalJson(toJsonValue(outcome.scope)).hash !== canonicalJson(toJsonValue(scope)).hash
  ) {
    throw new Error('Capture stop evidence belongs to another attempt.');
  }
  if (Math.abs(Date.now() - Date.parse(outcome.proof.observed_at)) < 30000) {
    return { proof: outcome.proof, unknown: outcome.result.status === 'unknown' };
  }
  const recorded = await withControllerAttempt(pool, scope, (_client, row) =>
    Promise.resolve(row.sandbox),
  );
  if (!recorded || !sandbox.stopped(outcome.proof, recorded)) {
    throw new Error('Capture stop evidence belongs to another sandbox.');
  }
  const proof = await sandbox.stop(config, launch.operation, recorded);
  return { proof, unknown: outcome.result.status === 'unknown' };
};

const uploadCaptureFiles = async ({
  config,
  pool,
  store,
  scope,
  signal,
  captured,
}: CaptureAttempt) => {
  const hash = captured.sha256;
  for (const [index] of captured.manifest.files.entries()) {
    signal.throwIfAborted();
    const reserved = await reserveTrialCaptureFile(pool, scope, { hash, index });
    if (!reserved) {
      continue;
    }
    try {
      const file = await openCaptureFile(
        captured.directory,
        'files/' + reserved.file.path,
        reserved.file.bytes,
      );
      try {
        await store.writeStaging(
          {
            bucket: config.S3_BUCKET,
            key: trialCaptureStaging(captured.manifest, hash, {
              index,
              transfer_id: reserved.transfer.id,
            }),
            bytes: reserved.file.bytes,
            sha256: reserved.file.sha256,
          },
          file.createReadStream({ autoClose: false }),
          signal,
        );
      } finally {
        await file.close();
      }
      await finishTrialCaptureFile(pool, scope, {
        hash,
        index,
        token: reserved.transfer.id,
        success: true,
      });
    } catch (error) {
      await finishTrialCaptureFile(pool, scope, {
        hash,
        index,
        token: reserved.transfer.id,
        success: false,
      });
      throw error;
    }
  }
};

const verifyCaptureOnce = async (attempt: CaptureAttempt) => {
  const { config, pool, store, scope, signal, root, captured } = attempt;
  const hash = captured.sha256;
  const reserved = await reserveTrialCaptureVerification(pool, scope, hash);
  if (!reserved) {
    return;
  }
  const { reference, outcome } = await measureControllerPhase(
    'verification',
    () =>
      verifyTrialCapture({
        store,
        bucket: config.S3_BUCKET,
        manifest: captured.manifest,
        work: reserved.work,
        hash,
        uploaded: reserved.state.completed,
        signal,
      }),
    scope,
  );
  await saveControllerFact(join(root, 'capture-verified.json'), {
    scope,
    sha256: hash,
    token: reserved.transfer.id,
    reference,
    outcome,
  });
  await finishTrialCaptureVerification(pool, scope, {
    hash,
    token: reserved.transfer.id,
    reference,
    outcome,
  });
};

const settleCaptureVerification = async (attempt: CaptureAttempt) => {
  const { pool, scope, root, captured } = attempt;
  const hash = captured.sha256;
  const saved = await optionalControllerFact(
    join(root, 'capture-verified.json'),
    controllerVerifiedCaptureSchema,
  );
  if (!saved) {
    await verifyCaptureOnce(attempt);
    return;
  }
  if (
    saved.sha256 !== hash ||
    canonicalJson(toJsonValue(saved.scope)).hash !== canonicalJson(toJsonValue(scope)).hash
  ) {
    throw new Error('Retained capture verification belongs to another scope.');
  }
  await finishTrialCaptureVerification(pool, scope, {
    hash,
    token: saved.token,
    reference: saved.reference,
    outcome: saved.outcome,
  });
};

const acknowledgeCapture = async (root: string) => {
  const previous = await optionalControllerFact(
    join(root, 'capture-acknowledged.json'),
    controllerVerifiedCaptureSchema,
  );
  const verified = await readControllerFact(
    join(root, 'capture-verified.json'),
    controllerVerifiedCaptureSchema,
  );
  if (!previous) {
    await saveControllerFact(join(root, 'capture-acknowledged.json'), verified);
  } else if (
    canonicalJson(toJsonValue(previous)).hash !== canonicalJson(toJsonValue(verified)).hash
  ) {
    throw new Error('Capture acknowledgement changed after publication.');
  }
};

/** One immutable capture; every storage operation is outside database transactions. */
export const captureControllerAttempt = async (
  config: ExecutionControllerConfig,
  capture: ControllerCapture,
  signal: AbortSignal,
) => {
  const { pool, scope } = capture;
  const root = controllerAttemptDirectory(config, scope);
  const captured = await measureControllerPhase(
    'collection',
    () => collectControllerCapture(config, pool, scope, signal),
    scope,
  );
  const attempt: CaptureAttempt = { ...capture, config, signal, root, captured };
  const { proof, unknown } = await readStopProof(attempt);
  const hash = captured.sha256;
  const reserved = await withControllerAttempt(pool, scope, (_client, row) =>
    Promise.resolve(row.capture?.state === 'reserved'),
  );
  if (reserved) {
    await holdTrialFinalization(pool, scope, { proof, uncertain: unknown });
  }
  await planTrialCapture(pool, scope, { manifest: captured.manifest, stop: proof });
  await measureControllerPhase('upload', () => uploadCaptureFiles(attempt), scope);
  await settleCaptureVerification(attempt);
  const applied = await applyTrialCapture(pool, scope, hash);
  await acknowledgeCapture(root);
  return applied;
};
