import { z } from 'zod';

export const evalStageSchema = z.enum([
  'readiness',
  'initialization',
  'task-preparation',
  'execution',
  'finalization',
]);
export const systemCodeErrorSchema = z.object({ code: z.string() });
export const messageOnlyErrorSchema = z
  .instanceof(Error)
  .refine((error) => !('stdout' in error) && !('stderr' in error));
export type EvalStage = z.infer<typeof evalStageSchema>;
