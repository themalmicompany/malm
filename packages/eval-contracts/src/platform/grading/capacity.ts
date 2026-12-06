import { savedCheckpointLimits } from '../capture/limits.ts';
import type { z } from 'zod';
import type { workerSavedCheckpointSchema } from '../rerun/checkpoint.schema.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';

export const gradeCheckpointFits = (
  baseline: Pick<
    z.infer<typeof workerSavedCheckpointSchema>,
    'redaction_checked' | 'files' | 'attempts'
  >,
) => {
  const metadataHeadroom = 80 * 1024;
  return (
    canonicalJson(toJsonValue(baseline)).bytes.byteLength + metadataHeadroom <=
    savedCheckpointLimits.metadata
  );
};
