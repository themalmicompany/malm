import { z } from 'zod';
import type { forwardedReviewModelSchema } from './forwarding/model.schema.ts';
import type { EvalAgent } from '@malm/eval-contracts';

export const reviewBackendResultSchema = z
  .object({
    status: z.enum(['completed', 'error', 'timed_out', 'cancelled']),
    output: z.string(),
    usage: z.record(z.string(), z.json()),
    logs: z.array(z.string()),
    error: z.string().nullable(),
    retryable: z.boolean().optional(),
  })
  .strict();

export const reviewRuntimeSchema = z
  .object({
    image_id: z.string(),
    client_version: z.string(),
    rewardkit_version: z.literal('0.2.3'),
  })
  .strict();

export const reviewExecutionInputSchema = z.custom<{
  runId?: string;
  runtime: z.infer<typeof reviewRuntimeSchema>;
  reviewer: EvalAgent;
  snapshot: string;
  prompt: string;
  schema: z.core.JSONSchema.JSONSchema;
  credential: string;
  forwardedModel?: z.infer<typeof forwardedReviewModelSchema>;
  reasoningEffort?: 'high' | null;
  signal?: AbortSignal;
  submissions?: {
    count: number;
    schema: z.core.JSONSchema.JSONSchema;
    onSubmission: (index: number, output: string) => Promise<void>;
  };
}>();
export type ReviewBackendResult = z.infer<typeof reviewBackendResultSchema>;
export type ReviewRuntime = z.infer<typeof reviewRuntimeSchema>;
export type ReviewExecutionInput = z.infer<typeof reviewExecutionInputSchema>;
