import { z } from 'zod';
import type { controllerExecutionSummarySchema } from '@malm/eval-contracts';
import type { executeReview } from '../../execution/review/execute-review.ts';
import type { prepareReviewRuntime } from '../../execution/review/runtime/prepare-runtime.ts';

export const analysisStateSchema = z
  .object({
    latest: z.uuid().nullable(),
    successful: z.uuid().nullable(),
  })
  .strict();
export const analysisOptionsSchema = z.custom<{
  signal?: AbortSignal;
  analysisId?: string;
  executionSummary?: z.infer<typeof controllerExecutionSummarySchema>;
  execute?: typeof executeReview;
  prepareRuntime?: typeof prepareReviewRuntime;
}>();
export type AnalysisOptions = z.infer<typeof analysisOptionsSchema>;
