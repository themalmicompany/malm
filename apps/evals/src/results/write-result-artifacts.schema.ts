import { z } from 'zod';
import { htmlReportStatusSchema } from './html/state/report-state.schema.ts';

export const jsonResultsStatusSchema = z.object({
  status: z.enum(['available', 'failed']),
  path: z.string(),
  generated_at: z.string().optional(),
  message: z.string().optional(),
  hint: z.string().optional(),
});
export const resultArtifactsSchema = z.object({
  report: htmlReportStatusSchema,
  results: jsonResultsStatusSchema,
});
export type ResultArtifacts = z.infer<typeof resultArtifactsSchema>;
