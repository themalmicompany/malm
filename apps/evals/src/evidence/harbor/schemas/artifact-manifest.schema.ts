import { z } from 'zod';

export const harborArtifactManifestSchema = z
  .array(
    z.object({
      source: z.string().describe('Original container path, not a host path to read.'),
      destination: z
        .string()
        .optional()
        .describe('Relative to the step directory, including artifacts/.'),
      type: z.enum(['file', 'directory']).optional(),
      status: z.enum(['ok', 'empty', 'failed', 'skipped']),
      service: z.string().nullable().optional(),
      error: z.string().optional(),
    }),
  )
  .describe(
    'Harbor collection outcomes. Failed/skipped exports do not prove the source file was absent.',
  );

export const harborSkippedEntriesSchema = z
  .array(z.string())
  .describe(
    'Paths, relative to a directory copy, of symlinks and special files its download skipped.',
  );
