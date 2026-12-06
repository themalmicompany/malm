import { z } from 'zod';

export const harborTrajectorySchema = z
  .object({
    schema_version: z.string(),
    session_id: z.string(),
    steps: z.array(
      z.object({
        step_id: z.number().int(),
        timestamp: z.string().optional(),
        source: z.string(),
        message: z.json().optional(),
        tool_calls: z
          .array(
            z.object({
              tool_call_id: z.string(),
              function_name: z.string(),
              arguments: z.json(),
            }),
          )
          .optional(),
        observation: z
          .object({
            results: z.array(
              z.object({
                source_call_id: z.string().nullable().optional(),
                // Harbor can omit a response body (for example, a web-search observation).
                // Missing content stays unknown; other steps remain readable.
                content: z.json().optional(),
                extra: z.json().optional(),
              }),
            ),
          })
          .optional(),
      }),
    ),
  })
  .describe(
    'Consumed recorded interactions, not complete behavior. Shell output is retained as recorded; exits and per-process timings are not inferred.',
  );

export type HarborTrajectory = z.infer<typeof harborTrajectorySchema>;
