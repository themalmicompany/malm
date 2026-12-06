import { z } from 'zod';

/** The Secret manifest the CLI writes to kubectl's stdin, as JSON. */
export const modelConfigManifestSchema = z.object({
  apiVersion: z.string(),
  kind: z.string(),
  metadata: z.object({
    name: z.string(),
    namespace: z.string(),
    labels: z.record(z.string(), z.string()),
  }),
  type: z.string(),
  stringData: z.record(z.string(), z.string()),
});
