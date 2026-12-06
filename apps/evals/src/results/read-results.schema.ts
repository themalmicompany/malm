import { z } from 'zod';
import type { readResults } from './read-results.ts';

export const resultSelectionSchema = z.object({
  execution_id: z.string().optional(),
  trial: z.string().optional(),
  scenario: z.string().optional(),
});
export type ResultSelection = z.infer<typeof resultSelectionSchema>;
export const evaluationResultsSchema = z.custom<Awaited<ReturnType<typeof readResults>>>();
export type EvaluationResults = z.infer<typeof evaluationResultsSchema>;
export const enoentErrorSchema = z.object({ code: z.literal('ENOENT') });
