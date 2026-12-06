import { measureControllerPhase } from '../telemetry.ts';
import { join } from 'node:path';
import type { Database } from '../../../../database/connection.ts';
import type { ObjectStore } from '@malm/object-storage';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { kubernetesStopProofSchema } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import {
  planTrialCapture,
  reserveTrialCaptureFile,
  finishTrialCaptureFile,
  reserveTrialCaptureVerification,
  finishTrialCaptureVerification,
  applyTrialCapture,
} from './plans.ts';
import { verifyTrialCapture, trialCaptureStaging } from './verify.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerLaunchFactSchema } from '../config.schema.ts';
import { controllerAttemptDirectory } from '../runtime.ts';
import { kubernetesControl } from '../control.ts';
import { optionalControllerFact, readControllerFact, saveControllerFact } from '../state.ts';
import { controllerVerifiedCaptureSchema } from './capture.schema.ts';
import { collectControllerCapture } from './collect.ts';
import { openCaptureFile } from './files.ts';
import { readCaptureOutcome } from './outcome.ts';
import { holdTrialFinalization, withControllerAttempt } from '../ownership.ts';

/** One immutable capture; every storage operation is outside database transactions. */
export const captureControllerAttempt = async (
  config: ExecutionControllerConfig,
  pool: Database,
  store: ObjectStore,
  scope: ControllerScope,
  signal: AbortSignal,
) => {
  const root = controllerAttemptDirectory(config, scope);
  const captured = await measureControllerPhase(
    'collection',
    () => collectControllerCapture(config, pool, scope, signal),
    scope,
  );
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
  const proof =
    Math.abs(Date.now() - Date.parse(outcome.proof.observed_at)) < 30000
      ? outcome.proof
      : kubernetesStopProofSchema.parse(
          await kubernetesControl(config, {
            ...launch.operation,
            operation: 'stop',
            identity: outcome.proof.identity,
          }),
        );
  const hash = captured.sha256;
  const reserved = await withControllerAttempt(pool, scope, (_client, row) =>
    Promise.resolve(row.capture?.state === 'reserved'),
  );
  if (reserved) {
    await holdTrialFinalization(pool, scope, proof, outcome.result.status === 'unknown');
  }
  await planTrialCapture(pool, scope, captured.manifest, proof);
  await measureControllerPhase(
    'upload',
    async () => {
      for (const [index] of captured.manifest.files.entries()) {
        signal.throwIfAborted();
        const reserved = await reserveTrialCaptureFile(pool, scope, hash, index);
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
                key: trialCaptureStaging(captured.manifest, hash, index, reserved.transfer.id),
                bytes: reserved.file.bytes,
                sha256: reserved.file.sha256,
              },
              file.createReadStream({ autoClose: false }),
              signal,
            );
          } finally {
            await file.close();
          }
          await finishTrialCaptureFile(pool, scope, hash, index, reserved.transfer.id, true);
        } catch (error) {
          await finishTrialCaptureFile(pool, scope, hash, index, reserved.transfer.id, false);
          throw error;
        }
      }
    },
    scope,
  );
  const saved = await optionalControllerFact(
    join(root, 'capture-verified.json'),
    controllerVerifiedCaptureSchema,
  );
  if (saved) {
    if (
      saved.sha256 !== hash ||
      canonicalJson(toJsonValue(saved.scope)).hash !== canonicalJson(toJsonValue(scope)).hash
    ) {
      throw new Error('Retained capture verification belongs to another scope.');
    }
    await finishTrialCaptureVerification(
      pool,
      scope,
      hash,
      saved.token,
      saved.reference,
      saved.outcome,
    );
  } else {
    const reserved = await reserveTrialCaptureVerification(pool, scope, hash);
    if (reserved) {
      const { reference, outcome } = await measureControllerPhase(
        'verification',
        () =>
          verifyTrialCapture(
            store,
            config.S3_BUCKET,
            captured.manifest,
            reserved.work,
            hash,
            reserved.state.completed,
            signal,
          ),
        scope,
      );
      await saveControllerFact(join(root, 'capture-verified.json'), {
        scope,
        sha256: hash,
        token: reserved.transfer.id,
        reference,
        outcome,
      });
      await finishTrialCaptureVerification(
        pool,
        scope,
        hash,
        reserved.transfer.id,
        reference,
        outcome,
      );
    }
  }
  const applied = await applyTrialCapture(pool, scope, hash);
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
  return applied;
};
