import { z } from 'zod';
export const artifactManifestSchema = z.object({ dependencies: z.record(z.string(), z.string()) });
export const artifactLockSchema = z.object({
  packages: z.record(
    z.string(),
    z.object({
      dependencies: z.record(z.string(), z.string()).optional(),
      version: z.string().optional(),
    }),
  ),
});
