import { z } from 'zod';

/** Consumed tool events from opencode run --format=json; other event kinds are ignored. */
export const openCodeToolEventSchema = z.object({
  type: z.literal('tool_use'),
  timestamp: z.number().optional(),
  part: z.object({
    callID: z.string(),
    tool: z.string(),
    state: z.object({
      status: z.enum(['pending', 'running', 'completed', 'error']),
      input: z.json(),
      output: z.string().optional(),
      error: z.string().optional(),
      metadata: z
        .object({ exit: z.number().int().nullable().optional(), truncated: z.boolean().optional() })
        .optional(),
    }),
  }),
});
