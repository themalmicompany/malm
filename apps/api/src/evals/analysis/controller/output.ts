import { join } from 'node:path';
import { canonicalJson, ObjectStoreError, parseJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import { analysisArtifactLimits, checkpointReferenceSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { analysisOutputSchema } from './controller.schema.ts';
import { optionalControllerFact, saveControllerFact } from '../../executions/controller/state.ts';
import { uploadCapturedFile } from '../../executions/controller/capture/transfers.ts';

type AnalysisPublication = {
  store: ObjectStore;
  bucket: string;
  root: string;
  prefix: string;
  output: z.infer<typeof analysisOutputSchema>;
  grant: (bytes: number, operations: number) => Promise<void>;
  resuming: boolean;
  signal: AbortSignal;
};

export const publishAnalysisOutput = async ({
  store,
  bucket,
  root,
  prefix,
  output,
  grant,
  resuming,
  signal,
}: AnalysisPublication) => {
  const encoded = canonicalJson(toJsonValue(output.manifest));
  if (encoded.bytes.length > analysisArtifactLimits.metadata) {
    throw new Error('Analysis checkpoint metadata exceeds its publication bound.');
  }
  const publish = async (
    ref: z.infer<typeof checkpointReferenceSchema>,
    write: () => Promise<unknown>,
  ) => {
    signal.throwIfAborted();
    const fact = join(root, `published-${canonicalJson(toJsonValue(ref)).hash}.json`);
    const receipt = await optionalControllerFact(fact, checkpointReferenceSchema);
    if (receipt) {
      if (receipt.key !== ref.key || receipt.sha256 !== ref.sha256 || receipt.bytes !== ref.bytes) {
        throw new Error('Analysis publication differs from its original receipt.');
      }
      return;
    }
    if (resuming) {
      // The last write can have succeeded just before the controller lost its acknowledgement.
      await grant(ref.bytes, 1);
      const sealed = await store.verify({ bucket, ...ref }, signal).catch((error: unknown) => {
        if (!(error instanceof ObjectStoreError && error.code === 'object_not_found')) {
          throw error;
        }
        return null;
      });
      if (sealed) {
        await saveControllerFact(fact, ref);
        return;
      }
    }
    await write();
    await saveControllerFact(fact, ref);
  };

  for (const file of output.manifest.files) {
    const ref = { key: `${prefix}/objects/${file.sha256}`, sha256: file.sha256, bytes: file.bytes };
    await publish(ref, () =>
      uploadCapturedFile(
        store,
        bucket,
        { prefix, staging: output.manifest.analysis_id, grant },
        output.directory,
        file,
        signal,
      ),
    );
  }
  const ref = {
    key: `${prefix}/manifests/${encoded.hash}`,
    sha256: encoded.hash,
    bytes: encoded.bytes.length,
  };
  await publish(ref, async () => {
    await grant(ref.bytes * 2, 2);
    const saved = await store.putJson(
      { bucket, key: ref.key },
      parseJson(Buffer.from(encoded.bytes).toString('utf8')),
      { maxBytes: analysisArtifactLimits.metadata, signal },
    );
    if (saved.sha256 !== ref.sha256 || saved.bytes !== ref.bytes) {
      throw new Error('Analysis checkpoint bytes changed during publication.');
    }
  });
  return ref;
};
