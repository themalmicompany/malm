import { z } from 'zod';

export const errorValueSchema = z.json();
export type ErrorValue = z.infer<typeof errorValueSchema>;

export const errorDetailsSchema = z.record(z.string(), errorValueSchema).readonly();
export const errorDefinitionSchema = z.object({
  code: z.string(),
  message: z.string(),
  hint: z.string(),
  details: errorDetailsSchema.optional(),
  exitCode: z.number().optional(),
  retryable: z.boolean().optional(),
});
