import { z } from 'zod';
import { preparationOptionsSchema } from '../prepare.schema.ts';

export const preparationContextSchema = z.object({
  preparation: preparationOptionsSchema,
  runner: z.enum(['host', 'pod']),
  signal: z.instanceof(AbortSignal),
  state: z.enum(['open', 'closing']),
  pending: z.set(z.promise(z.void())),
  queue: z.promise(z.void()),
});
export const dockerBytesSchema = z.object({
  stdout: z.instanceof(Buffer),
  stderr: z.instanceof(Buffer),
});
export const dockerTextSchema = z.object({ stdout: z.string(), stderr: z.string() });

export { preparationDrainedSchema, preparationFinishedSchema } from '@malm/eval-contracts';
