import { z } from 'zod';
import { preparationOptionsSchema } from '../prepare.schema.ts';

export const preparationContextSchema = z.object({
  preparation: preparationOptionsSchema,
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
