import type { z } from 'zod';
import type { resultCaptureManifestSchema } from './manifest.schema.ts';

export const nativeCheckpointLimits = {
  metadata: 256 * 1024,
  execution: 1024 ** 2,
};
export const savedCheckpointLimits = {
  metadata: 1024 ** 2,
  execution: 2 * 1024 ** 2,
};
export const checkpointLimits = (manifest: z.infer<typeof resultCaptureManifestSchema>) =>
  'kind' in manifest && ['grade', 'rerun'].includes(manifest.kind)
    ? savedCheckpointLimits
    : nativeCheckpointLimits;

export const checkpointJsonBytes = (
  manifest: z.infer<typeof resultCaptureManifestSchema>,
  path: string,
) => (path === 'execution.json' ? checkpointLimits(manifest).execution : 1024 ** 2);
