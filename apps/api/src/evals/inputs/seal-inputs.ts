import { toJsonValue } from '@malm/contracts';
import { inputManifestSchema } from '@malm/eval-contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { uploadStateSchema } from './inputs.schema.ts';
import type { z } from 'zod';

export const sealInputs = async ({
  store,
  bucket,
  orgId,
  evaluationId,
  plan,
  signal,
}: {
  store: ObjectStore;
  bucket: string;
  orgId: string;
  evaluationId: string;
  plan: z.infer<typeof uploadStateSchema>;
  signal: AbortSignal;
}) => {
  const base = `orgs/${orgId}/evaluations/${evaluationId}/inputs/${plan.id}`;
  const files = [];
  for (const [index, file] of plan.files.entries()) {
    const key = `${base}/files/${String(index)}-${file.sha256}`;
    await store.seal({ bucket, key, ...file }, `${base}/staging/${String(index)}`, signal);
    files.push({ ...file, key });
  }
  const manifest = inputManifestSchema.parse({
    schema_version: 1,
    org_id: orgId,
    evaluation_id: evaluationId,
    revision: plan.revision,
    upload_id: plan.id,
    files,
  });
  const object = await store.putJson(
    { bucket, key: `${base}/manifest.json` },
    toJsonValue(manifest),
    {
      maxBytes: 262144,
      signal,
    },
  );
  return {
    key: object.key,
    sha256: object.sha256,
    bytes: object.bytes,
    revision: plan.revision,
  };
};
