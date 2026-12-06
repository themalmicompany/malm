import { z } from 'zod';
import { interfaceUsageSchema, interfaceFeedbackSchema } from './debrief.schema.ts';

export const conversationSchema = z.object({
  steps: z.array(
    z.object({
      source: z.string(),
      message: z.json().optional(),
      tool_calls: z.array(z.json()).optional(),
    }),
  ),
});
export const referenceSchema = z.object({ path: z.string(), pointer: z.string().optional() });
const availableFeedbackSchema = interfaceFeedbackSchema.omit({ interface_usage: true }).extend({
  interface_usage: interfaceUsageSchema.nullable(),
  issues: z.array(z.string()).optional(),
});
export const debriefEvidenceSchema = z.union([
  z.object({
    status: z.literal('available'),
    attribution: z.literal('agent_reported'),
    reference: referenceSchema,
    data: availableFeedbackSchema,
  }),
  z.object({
    status: z.enum(['invalid', 'pending', 'unavailable']),
    reference: referenceSchema,
    reason: z.string(),
  }),
]);
export const jsonArraySchema = z.array(z.json());
export const textSchema = z.string();
export const jsonObjectSchema = z.record(z.string(), z.json());
export type Conversation = z.infer<typeof conversationSchema>;
export type Reference = z.infer<typeof referenceSchema>;
export type DebriefEvidence = z.infer<typeof debriefEvidenceSchema>;
