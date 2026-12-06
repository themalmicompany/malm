import { z } from 'zod';

export const preparationProgressSchema = z.function({
  input: [z.enum(['starting', 'building-image', 'completed'])],
  output: z.void(),
});
export type PreparationProgress = z.infer<typeof preparationProgressSchema>;
export { preparationOptionsSchema, preparationOwnerSchema } from '@malm/eval-contracts';
export type { PreparationOptions } from '@malm/eval-contracts';
