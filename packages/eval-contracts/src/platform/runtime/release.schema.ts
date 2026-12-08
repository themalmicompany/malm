import { z } from 'zod';
import { sha256Schema } from '../inputs.schema.ts';

/** The Node every runtime image runs; the Dockerfiles pin the same version. */
export const evaluationRuntimeNode = '22.23.5';

export const evaluationReleaseManifestSchema = z.object({
  node: z.literal(evaluationRuntimeNode),
  controller_stdio: z.literal(true).optional(),
  /** Optional so historical manifests keep parsing; absence means finalized readers only. */
  analysis_sources: z.array(z.enum(['finalized', 'ready'])).optional(),
  files: z.record(
    z.string(),
    z.object({ sha256: sha256Schema, bytes: z.number().int().nonnegative() }),
  ),
});
