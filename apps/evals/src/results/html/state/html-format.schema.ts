import { z } from 'zod';
import type { EvaluationResults } from '../../read-results.schema.ts';

export const reportExecutionSchema = z.custom<EvaluationResults['executions'][number]>();
export const reportTrialSchema =
  z.custom<z.infer<typeof reportExecutionSchema>['trials'][number]>();
export const interfaceCallCountObservationSchema = z.object({
  confirmed_calls: z.number().int().nonnegative(),
  max_calls: z.number().int().nonnegative(),
  coverage: z.enum(['complete', 'partial', 'unavailable']),
});
export type ReportExecution = z.infer<typeof reportExecutionSchema>;
export type ReportTrial = z.infer<typeof reportTrialSchema>;
