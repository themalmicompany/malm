import { z } from 'zod';

export const analysisDocumentSchema = z.object({
  path: z.string(),
  status: z.enum(['available', 'unavailable']),
  sha256: z.string().nullable(),
  bytes: z.number().nullable(),
  text: z.string().nullable(),
  reason: z
    .enum(['missing', 'unreadable', 'symlink', 'credential', 'binary', 'size_limit', 'count_limit'])
    .nullable(),
});
export type AnalysisDocument = z.infer<typeof analysisDocumentSchema>;
