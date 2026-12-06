import { z } from 'zod';

export const commandDifferenceSchema = z.object({
  kind: z.string(),
  expected: z.string(),
  observed: z.string().nullable(),
  explanation: z.string(),
});
export const mcpAttemptsSchema = z.object({
  attempts: z
    .array(
      z.object({
        verdict: z.string(),
        explanation: z.string(),
        observation: z.object({ tool: z.string(), arguments: z.json() }),
      }),
    )
    .min(1),
});
export const unmatchedCommandsSchema = z.object({
  attempts: z.array(z.json()),
  observed_commands: z.array(
    z.object({
      command: z.array(z.string().nullable()),
      closest_alternative: z.number(),
      differences: z.array(commandDifferenceSchema),
    }),
  ),
});
export const noMatchingCallSchema = z.object({ attempts: z.array(z.json()).length(0) });

export const sequenceObservationSchema = z.object({
  steps: z.array(z.string()),
  matched_calls: z.array(
    z.object({
      requirement_id: z.string(),
      kind: z.enum(['cli', 'mcp', 'tool']),
      call_id: z.string(),
    }),
  ),
  blocked_step: z.string().nullable(),
});

/** Bounded view of the saved observation finding; exact values stay in the cited receipts. */
export const mtestObservationFactsViewSchema = z.object({
  issue_id: z.string(),
  changed: z.array(z.string()),
});
export const mtestObservationReasonViewSchema = z.object({ reason: z.string() });
