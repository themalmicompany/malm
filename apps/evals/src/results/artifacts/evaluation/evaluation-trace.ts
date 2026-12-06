import { type RuntimeValue } from '@malm/contracts';
import {
  type EvaluationTraceArtifact,
  evaluationArtifactSchemaVersion,
  evaluationTraceArtifactSchema,
} from '@malm/eval-contracts';
import type { HarborTrajectory } from '../../../evidence/harbor/schemas/trajectory.schema.ts';
import { isoDateTimeSchema } from '../../html/trace/render-trace.schema.ts';
import { createTraceValueRedactor } from '../../trace/redact-trace-value.ts';

const MAX_TRACE_STEPS = 200;
const MAX_STEP_ITEMS = 100;
const MAX_ITEM_CHARS = 16_000;
const MAX_TRACE_CHARS = 500_000;

export const toEvaluationTraceArtifact = (
  trajectory: HarborTrajectory,
  context: {
    generatedAt: string;
    evaluationId: string;
    executionId: string;
    trialId: string;
    attempt?: number;
    scenarioId: string;
    secrets?: string[];
    workingDirectory?: string;
    complete?: boolean;
  },
): EvaluationTraceArtifact => {
  const redact = createTraceValueRedactor(context.secrets ?? []);
  let remaining = context.complete ? Infinity : MAX_TRACE_CHARS;
  const stepLimit = context.complete ? trajectory.steps.length : MAX_TRACE_STEPS;
  const itemLimit = context.complete ? Infinity : MAX_STEP_ITEMS;
  let truncated = trajectory.steps.length > stepLimit;
  const content = (value: RuntimeValue, kind: 'markdown' | 'plain') => {
    const safe = redact(value);
    const limit = Math.min(remaining, context.complete ? safe.length : MAX_ITEM_CHARS);
    const visible = safe.slice(0, limit);
    const wasTruncated = visible.length < safe.length;
    remaining -= visible.length;
    truncated ||= wasTruncated;
    return { kind, value: visible, truncated: wasTruncated } as const;
  };
  const visibleSteps = trajectory.steps.slice(0, stepLimit);
  const callIds = new Set(
    visibleSteps.flatMap((step) =>
      (step.tool_calls ?? []).slice(0, itemLimit).map((call) => call.tool_call_id),
    ),
  );
  const responses = Map.groupBy(
    trajectory.steps.flatMap((step) => step.observation?.results ?? []),
    (result) => result.source_call_id,
  );
  const renderedCalls = new Set<string>();
  const steps = [];

  for (const step of visibleSteps) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const calls = (step.tool_calls ?? []).slice(0, itemLimit);
    const results = (step.observation?.results ?? []).slice(0, itemLimit);
    truncated ||=
      (step.tool_calls?.length ?? 0) > itemLimit ||
      (step.observation?.results.length ?? 0) > itemLimit;
    steps.push({
      step_id: step.step_id,
      ...(isoDateTimeSchema.safeParse(step.timestamp).success ? { timestamp: step.timestamp } : {}),
      source: step.source,
      message: step.message === undefined ? null : content(step.message, 'markdown'),
      tool_calls: calls.map((call) => {
        const fields =
          typeof call.arguments === 'object' &&
          call.arguments !== null &&
          !Array.isArray(call.arguments)
            ? call.arguments
            : {};
        const recordedLabel = [
          fields['cmd'],
          fields['command'],
          fields['input'],
          fields['description'],
        ].find((value) => typeof value === 'string' && value.trim());
        const label =
          redact(recordedLabel ?? call.function_name)
            .trim()
            .split('\n')[0] || call.function_name;
        const outputs =
          !call.tool_call_id || renderedCalls.has(call.tool_call_id)
            ? []
            : (responses.get(call.tool_call_id) ?? []).slice(0, itemLimit);
        renderedCalls.add(call.tool_call_id);
        return {
          id: call.tool_call_id || null,
          name: call.function_name,
          label: label.slice(0, 120),
          input: content(call.arguments, 'plain'),
          outputs: outputs.map((output) => ({
            content: output.content === undefined ? null : content(output.content, 'plain'),
          })),
        };
      }),
      outputs: results
        .filter((result) => !result.source_call_id || !callIds.has(result.source_call_id))
        .map((result) => ({
          call_id: result.source_call_id || null,
          content: result.content === undefined ? null : content(result.content, 'plain'),
        })),
    });
  }

  return evaluationTraceArtifactSchema.parse({
    schema_version: evaluationArtifactSchemaVersion,
    generated_at: context.generatedAt,
    evaluation_id: context.evaluationId,
    execution_id: context.executionId,
    trial_id: context.trialId,
    attempt: context.attempt ?? 1,
    scenario_id: context.scenarioId,
    environment: context.workingDirectory ? { working_directory: context.workingDirectory } : null,
    steps,
    truncated,
  });
};
