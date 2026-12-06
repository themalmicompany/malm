import { z } from 'zod';
import { evaluationArtifactSchemaVersion } from './evaluation-results-artifact.schema.ts';

const text = z.string().min(1);
const dateTime = z.iso.datetime({ offset: true });

const traceContentSchema = z
  .object({
    kind: z.enum(['markdown', 'plain']),
    value: z.string(),
    truncated: z.boolean(),
  })
  .strict();

const traceOutputSchema = z.object({ content: traceContentSchema.nullable() }).strict();

const traceToolCallSchema = z
  .object({
    id: text.nullable(),
    name: text,
    label: text,
    input: traceContentSchema,
    outputs: z.array(traceOutputSchema),
  })
  .strict();

const traceStepSchema = z
  .object({
    step_id: z.number().int(),
    timestamp: dateTime.optional(),
    source: text,
    message: traceContentSchema.nullable(),
    tool_calls: z.array(traceToolCallSchema),
    outputs: z.array(
      z
        .object({
          call_id: z.string().nullable(),
          content: traceContentSchema.nullable(),
        })
        .strict(),
    ),
  })
  .strict();

export const evaluationTraceArtifactSchema = z
  .object({
    schema_version: z.literal(evaluationArtifactSchemaVersion),
    generated_at: dateTime,
    evaluation_id: text,
    execution_id: text,
    trial_id: text,
    attempt: z.number().int().positive(),
    scenario_id: text,
    environment: z.object({ working_directory: text }).strict().nullable(),
    steps: z.array(traceStepSchema),
    truncated: z.boolean(),
  })
  .strict()
  .describe('Public, redacted interaction trace for one evaluation trial.');

export type EvaluationTraceArtifact = z.infer<typeof evaluationTraceArtifactSchema>;
