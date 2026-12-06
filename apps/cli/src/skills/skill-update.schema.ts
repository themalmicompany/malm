import { z } from 'zod';
import { errorValueSchema } from '../errors.schema.ts';
import { lifecycleResultSchema } from './skill-lifecycle.schema.ts';

export const updateResultSchema = lifecycleResultSchema.extend({
  previous_version: z.string(),
  version: z.string(),
});
export const statusEnvelopeSchema = z.object({
  schema_version: z.literal('2.0.0'),
  ok: z.literal(true),
  data: z.object({ skills_ready: z.boolean(), skills: lifecycleResultSchema.shape.skills }),
});
export const updatedCliErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    hint: z.string().optional(),
    details: z.record(z.string(), errorValueSchema).optional(),
  }),
});
