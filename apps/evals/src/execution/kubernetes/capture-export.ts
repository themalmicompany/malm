import { join } from 'node:path';
import { lstat } from 'node:fs/promises';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import {
  computeCaptureDirectory,
  controllerScopeSchema,
  controllerTrialCheckpointSchema,
  nativeCheckpointLimits,
} from '@malm/eval-contracts';
import { computeGreeting } from './bounded-scope.ts';
import { digest, reader } from '../../supervision/capture/files.ts';

export const exportComputeCapture = async (
  module: string,
  trialId: string | undefined,
  attempt: string | undefined,
) => {
  const trial = controllerScopeSchema.pick({ trial_id: true, attempt: true }).parse({
    trial_id: trialId,
    attempt: Number(attempt),
  });
  const { release } = await computeGreeting(module);
  const checkpoint = join(computeCaptureDirectory(trial), 'checkpoint');
  const write = (bytes: Buffer) =>
    new Promise<void>((resolve, reject) => {
      process.stdout.write(bytes, (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  // Exec streams drop output still in flight when this process exits first, so stay
  // until the controller has read the whole export and closes stdin.
  const released = () =>
    new Promise<void>((resolve) => {
      process.stdin.once('end', resolve).resume();
    });
  const exists = await lstat(checkpoint).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      return false;
    },
  );
  if (!exists) {
    await write(Buffer.from('checkpoint missing\n'));
    await released();
    return;
  }
  const source = await reader(checkpoint, []);
  try {
    const body = await source.read('manifest.json');
    if (!body || body.byteLength > nativeCheckpointLimits.metadata) {
      throw new Error('Compute checkpoint manifest exceeds its allowance.');
    }
    const manifest = controllerTrialCheckpointSchema.parse(parseJson(body.toString('utf8')));
    if (
      manifest.trial_id !== trial.trial_id ||
      manifest.attempt !== trial.attempt ||
      manifest.release_hash !== release ||
      !Buffer.from(canonicalJson(toJsonValue(manifest)).bytes).equals(body)
    ) {
      throw new Error('Compute checkpoint manifest differs from the sealed scope.');
    }
    await write(Buffer.concat([body, Buffer.from('\n')]));
    for (const file of manifest.files) {
      const bytes = await source.read('files/' + file.path);
      if (!bytes || bytes.length !== file.bytes || digest(bytes) !== file.sha256) {
        throw new Error('Compute checkpoint file differs from the sealed inventory.');
      }
      await write(bytes);
    }
  } finally {
    await source.close();
  }
  await released();
};
