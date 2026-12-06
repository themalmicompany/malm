import {
  analysisMeasurementSchema,
  type analysisPatternSchema,
  type AnalystOutput,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { AnalysisObservation } from './packet.schema.ts';

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length
    ? ((sorted[middle] ?? 0) + (sorted[sorted.length % 2 ? middle : middle - 1] ?? 0)) / 2
    : null;
};

/** Exact recorded events and literal mentions are different measurements, never model-supplied counts. */
export const measureAnalysis = (
  observations: AnalysisObservation[],
  patterns: z.infer<typeof analysisPatternSchema>[] = [],
) => {
  const measurements: z.infer<typeof analysisMeasurementSchema>[] = [];
  for (const [executionIndex, [executionId, trials]] of [
    ...Map.groupBy(observations, (entry) => entry.execution_id),
  ].entries()) {
    const complete = trials.filter((entry) => entry.trace && !entry.trace.truncated).length;
    const partial = trials.filter((entry) => entry.trace?.truncated).length;
    const shared = {
      execution_id: executionId,
      run_label: trials[0]?.run_label ?? executionId,
      total_trials: trials.length,
      complete_trials: complete,
      partial_trials: partial,
      missing_trials: trials.length - complete - partial,
      matched_trial_ids: [],
    };
    const calls = trials
      .filter((entry) => entry.trace)
      .map(
        (entry) =>
          entry.trace?.steps.reduce((total, step) => total + step.tool_calls.length, 0) ?? 0,
      );
    const durations = trials.flatMap((entry) =>
      entry.duration_seconds === null ? [] : [entry.duration_seconds],
    );
    for (const [kind, values, label] of [
      ['tool_calls', calls, 'Median recorded tool calls'],
      ['duration_seconds', durations, 'Median recorded trial duration (seconds)'],
    ] as const) {
      measurements.push({
        ...shared,
        id: `measurement-${String(executionIndex)}-${kind}`,
        kind,
        label,
        value: median([...values]),
        sample_size: values.length,
      });
    }
    const scenarios = [...Map.groupBy(trials, (entry) => entry.scenario_id)];
    if (scenarios.length > 1) {
      for (const [scenarioIndex, [scenarioId, scenarioTrials]] of scenarios.entries()) {
        const scoped = measureAnalysis(scenarioTrials);
        measurements.push(
          ...scoped.map((item) => ({
            ...item,
            id: `measurement-${String(executionIndex)}-scenario-${String(scenarioIndex)}-${item.kind}`,
            scenario_id: scenarioId,
            run_label: `${item.run_label} / ${scenarioId}`,
          })),
        );
      }
    }
    for (const pattern of patterns) {
      if (pattern.execution_ids && !pattern.execution_ids.includes(executionId)) {
        continue;
      }
      const scoped = trials.filter(
        (entry) => !pattern.scenario_ids || pattern.scenario_ids.includes(entry.scenario_id),
      );
      if (!scoped.length) {
        continue;
      }
      const scopedComplete = scoped.filter((entry) => entry.trace && !entry.trace.truncated).length;
      const scopedPartial = scoped.filter((entry) => entry.trace?.truncated).length;
      const matched = scoped.filter((entry) =>
        entry.trace?.steps.some(
          (step) =>
            step.tool_calls.some((call) =>
              pattern.field === 'tool_name'
                ? call.name === pattern.match
                : pattern.field === 'tool_input'
                  ? call.input.value.includes(pattern.match)
                  : call.outputs.some((output) => output.content?.value.includes(pattern.match)),
            ) ||
            (pattern.field === 'tool_output' &&
              step.outputs.some((output) => output.content?.value.includes(pattern.match))),
        ),
      );
      measurements.push({
        ...shared,
        id: `${pattern.id}-execution-${String(executionIndex)}`,
        pattern_id: pattern.id,
        kind: 'pattern',
        label: `${pattern.field === 'tool_name' ? 'Tool calls named' : pattern.field === 'tool_input' ? 'Tool inputs containing' : 'Tool outputs containing'} ${JSON.stringify(pattern.match)}${pattern.scenario_ids ? ` (scenarios: ${pattern.scenario_ids.join(', ')})` : ''}`,
        value: matched.length,
        sample_size: scopedComplete + scopedPartial,
        total_trials: scoped.length,
        complete_trials: scopedComplete,
        partial_trials: scopedPartial,
        missing_trials: scoped.length - scopedComplete - scopedPartial,
        matched_trial_ids: matched.map((entry) => entry.source_trial_id),
      });
    }
  }
  return measurements.map((item) => analysisMeasurementSchema.parse(item));
};

export const validateMeasurementReferences = (
  output: AnalystOutput,
  observations: AnalysisObservation[],
) => {
  const patterns = output.patterns ?? [];
  if (new Set(patterns.map((item) => item.id)).size !== patterns.length) {
    throw new Error('Duplicate measurement pattern ID.');
  }
  for (const pattern of patterns) {
    if (
      pattern.execution_ids?.some(
        (id) => !observations.some((entry) => entry.execution_id === id),
      ) ||
      pattern.scenario_ids?.some((id) => !observations.some((entry) => entry.scenario_id === id))
    ) {
      throw new Error('A measurement pattern references an unknown execution or scenario.');
    }
  }
  const measurements = measureAnalysis(observations, patterns);
  for (const pattern of patterns) {
    if (!measurements.some((item) => item.pattern_id === pattern.id && (item.value ?? 0) > 0)) {
      throw new Error(`Pattern ${pattern.id} does not match recorded interactions.`);
    }
  }
  for (const finding of output.findings) {
    if (
      (finding.pattern_ids ?? []).some((id) => !patterns.some((pattern) => pattern.id === id)) ||
      (finding.measurement_ids ?? []).some((id) => !measurements.some((item) => item.id === id))
    ) {
      throw new Error('A finding references an unknown measurement or pattern.');
    }
  }
  return measurements;
};
