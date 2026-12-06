import { z } from 'zod';

/** HTTP API error body; the CLI adds its own presentation envelope. */
export const apiErrorResponseSchema = z
  .object({
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        retryable: z.boolean(),
        request_id: z.string(),
        hint: z.string(),
        details: z.record(z.string(), z.json()).optional(),
      })
      .strict(),
  })
  .strict();
