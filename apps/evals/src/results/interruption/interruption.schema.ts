import { z } from 'zod';

const statusDetail = z.object({ http_status_code: z.number().int().nullish() });

export const codexErrorInfoSchema = z.union([
  z.enum(['usage_limit_exceeded', 'rate_limit_exceeded', 'unauthorized']),
  z.object({ http_connection_failed: statusDetail }).strict(),
  z.object({ response_stream_connection_failed: statusDetail }).strict(),
  z.object({ response_stream_disconnected: statusDetail }).strict(),
  z.object({ response_too_many_failed_attempts: statusDetail }).strict(),
]);

/**
 * The terminal `turn.failed` event of the `codex exec --json` stream Harbor saves as
 * `codex.txt`. `type: "error"` events are retry notices and never decide.
 */
export const codexErrorEventSchema = z.object({
  type: z.literal('turn.failed'),
  message: z.string().optional(),
  error: z
    .object({
      message: z.string().optional(),
      codex_error_info: z.json().optional(),
    })
    .optional(),
  codex_error_info: z.json().optional(),
});

/**
 * The provider error embedded as JSON in a plan `turn.failed` message when Codex
 * asks the ChatGPT backend for a model the account cannot access.
 */
export const planModelRejectionSchema = z.looseObject({
  error: z.looseObject({
    code: z.string().optional(),
    subreason: z.string().optional(),
  }),
});

export const interruptionFixtureSchema = z.object({
  result: z.json(),
  codex: z.array(z.string()),
});

export const interruptionFixturesSchema = z.record(z.string(), interruptionFixtureSchema);
