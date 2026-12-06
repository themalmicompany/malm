import { z } from 'zod';

export const executionProgressSchema = z.function({
  input: [
    z.enum(['starting', 'writing-job', 'running', 'grading', 'completed', 'failed', 'cancelled']),
  ],
  output: z.void(),
});
export type ExecutionProgress = z.infer<typeof executionProgressSchema>;
