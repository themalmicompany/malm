import { z } from 'zod';

const codexMcpToolCallSchema = z.object({
  type: z.literal('McpToolCall'),
  id: z.string(),
  server: z.string(),
  tool: z.string(),
  arguments: z.json(),
  status: z.string(),
  result: z
    .object({
      isError: z.boolean().optional(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
      structuredContent: z.json().optional(),
    })
    .nullable()
    .optional(),
});

const codexCommandExecutionSchema = z
  .object({
    type: z.literal('CommandExecution'),
    id: z.string(),
    command: z.array(z.string()),
    status: z.string(),
    stdout: z.string().optional(),
    aggregated_output: z.string().optional(),
    exit_code: z.number().int().nullable(),
  })
  .transform(({ stdout, aggregated_output, ...item }, context) => {
    const output = stdout ?? aggregated_output;
    if (output === undefined) {
      context.addIssue({ code: 'custom', message: 'Missing command output.' });
      return z.NEVER;
    }
    return { ...item, stdout: output };
  });

export const codexShellArgumentsSchema = z.object({ cmd: z.string() });
export const codexResponseTextSchema = z.string();
export const codexToolTimingSchema = z.object({
  payload: z
    .object({
      started_at_ms: z.number().int().nonnegative(),
      completed_at_ms: z.number().int().nonnegative(),
    })
    .refine((value) => value.completed_at_ms >= value.started_at_ms),
});
export const codexSessionRecordSchema = z.object({
  type: z.string(),
  payload: z.object({
    type: z.string().optional(),
    id: z.string().optional(),
    turn_id: z.string().optional(),
    call_id: z.string().optional(),
    item: z.object({ id: z.string(), type: z.string() }).optional(),
  }),
});

export const codexToolEventSchema = z
  .object({
    timestamp: z.string(),
    type: z.literal('event_msg'),
    payload: z.object({
      type: z.literal('item_completed'),
      thread_id: z.string().optional(),
      turn_id: z.string().optional(),
      item: z.discriminatedUnion('type', [codexMcpToolCallSchema, codexCommandExecutionSchema]),
    }),
  })
  .describe(
    'Consumed Codex native completed-tool events. Other session events are deliberately ignored; these are not a full agent history schema.',
  );
export type CodexToolEvent = z.infer<typeof codexToolEventSchema>;
