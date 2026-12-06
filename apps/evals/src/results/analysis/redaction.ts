import type { z } from 'zod';
import type { analysisSourceSchema, analysisTraceSchema } from './input/packet.schema.ts';

/** Redact authored content without rewriting identities, timestamps, hashes or enums. */
export const redactAnalysisSource = (
  source: z.infer<typeof analysisSourceSchema>,
  redact: (text: string) => string,
) => {
  const error = (value: NonNullable<typeof source.failure>) => ({
    ...value,
    message: redact(value.message),
    hint: redact(value.hint),
  });
  return {
    ...source,
    candidate: { ...source.candidate, name: redact(source.candidate.name) },
    failure: source.failure ? error(source.failure) : null,
    finalization_errors: source.finalization_errors.map(error),
    grading_errors: source.grading_errors.map(redact),
    scenarios: source.scenarios.map((scenario) => ({ ...scenario, task: redact(scenario.task) })),
    trials: source.trials.map((trial) => ({
      ...trial,
      judging: trial.judging
        ? {
            ...trial.judging,
            message: trial.judging.message === null ? null : redact(trial.judging.message),
          }
        : undefined,
      findings: trial.findings.map((finding) => ({
        ...finding,
        explanation: redact(finding.explanation),
      })),
      reviews: trial.reviews.map((review) => ({
        ...review,
        explanation: redact(review.explanation),
        supporting_interaction:
          review.supporting_interaction === null ? null : redact(review.supporting_interaction),
      })),
      limitations: trial.limitations.map(redact),
      feedback: trial.feedback
        ? {
            ...trial.feedback,
            interface_usage: {
              ...trial.feedback.interface_usage,
              explanation: redact(trial.feedback.interface_usage.explanation),
            },
            friction: trial.feedback.friction.map((item) => ({
              interaction: redact(item.interaction),
              observation: redact(item.observation),
              impact: redact(item.impact),
              suggested_improvement:
                item.suggested_improvement === null ? null : redact(item.suggested_improvement),
            })),
            helpful: trial.feedback.helpful.map((item) => ({
              interaction: redact(item.interaction),
              observation: redact(item.observation),
              benefit: redact(item.benefit),
            })),
          }
        : null,
    })),
  };
};

export const redactAnalysisTrace = (
  trace: z.infer<typeof analysisTraceSchema>,
  redact: (text: string) => string,
) => {
  const content = (
    value: NonNullable<z.infer<typeof analysisTraceSchema>['steps'][number]['message']>,
  ) => ({
    ...value,
    value: redact(value.value),
  });
  return {
    ...trace,
    environment: trace.environment
      ? { working_directory: redact(trace.environment.working_directory) }
      : null,
    steps: trace.steps.map((step) => ({
      ...step,
      message: step.message === null ? null : content(step.message),
      tool_calls: step.tool_calls.map((call) => ({
        ...call,
        label: redact(call.label),
        input: content(call.input),
        outputs: call.outputs.map((output) => ({
          ...output,
          content: output.content === null ? null : content(output.content),
        })),
      })),
      outputs: step.outputs.map((output) => ({
        ...output,
        content: output.content === null ? null : content(output.content),
      })),
    })),
  };
};
