import { z } from 'zod';

export const submitToolProbeSchema = z.object({
  valid: z.string(),
  tooBig: z.object({ error: z.string() }),
  missing: z.object({ error: z.string() }),
});

export const opencodeRetryResultSchema = z.object({
  error: z.string().nullable(),
  output: z.string(),
});

export const opencodeRetryMessagesSchema = z.array(
  z.object({
    parts: z
      .array(
        z.object({
          type: z.string(),
          tool: z.string().optional(),
          state: z
            .object({
              status: z.string(),
              input: z.unknown().optional(),
              error: z.string().optional(),
            })
            .optional(),
        }),
      )
      .optional(),
  }),
);
