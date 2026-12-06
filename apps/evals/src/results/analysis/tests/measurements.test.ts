import { expect, test } from 'vitest';
import { evaluationTraceArtifactSchema } from '@malm/eval-contracts';
import { measureAnalysis, validateMeasurementReferences } from '../input/measurements.ts';
import type { AnalysisObservation } from '../input/packet.schema.ts';
import { finalizeAnalysis, validateAnalysis } from '../input/validate.ts';
import { analysisHash } from '../settings.ts';

const observed = (
  id: string,
  execution: string,
  name: string,
  partial = false,
): AnalysisObservation => ({
  trial_id: id,
  source_attempt: 1,
  source_trial_id: id,
  execution_id: execution,
  run_label: execution,
  scenario_id: 'lookup',
  result: 'passed',
  duration_seconds: id === 'a' ? 10 : 20,
  evidence_ids: [`e-${id}`],
  trace: evaluationTraceArtifactSchema.parse({
    schema_version: '0.2.0',
    attempt: 1,
    generated_at: '2026-10-30T00:00:00Z',
    evaluation_id: 'fixture',
    execution_id: execution,
    trial_id: id,
    scenario_id: 'lookup',
    environment: null,
    truncated: partial,
    steps: [
      {
        step_id: 1,
        source: 'agent',
        message: null,
        outputs: [],
        tool_calls: [
          {
            id: 'c1',
            name,
            label: name,
            input: {
              kind: 'plain',
              value: 'getUserHoldings mentioned in source code',
              truncated: false,
            },
            outputs: [
              {
                content: { kind: 'plain', value: 'TypeError: old client setup', truncated: false },
              },
            ],
          },
        ],
      },
    ],
  }),
});

test('linked outcome counts are generated from exactly the cited trials, never model-selected cohorts', () => {
  const observation = observed('a', 'execution-a', 'exec');
  const evidence = {
    id: 'e-a',
    trial_id: 'a',
    grade_id: null,
    kind: 'trace' as const,
    support: 'interaction' as const,
    locator: 'step/1',
    source_sha256: 'a'.repeat(64),
    excerpt: 'The tool returned data.',
    truncated: false,
  };
  const finding = {
    id: 'f1',
    title: 'The tool returned data',
    observation: 'The exec tool returned data.',
    significance: 'The requested information was available.',
    support: 'interaction',
    attribution: 'interface',
    trial_ids: ['a'],
    evidence_ids: ['e-a'],
    fact_ids: [],
    limitations: [],
  };
  const catalog = {
    trial_ids: ['a'],
    observations: [observation],
    facts: [],
    evidence: [evidence],
  };
  const result = finalizeAnalysis(
    { findings: [{ ...finding, trial_ids: [] }], recommendations: [] },
    catalog,
  );
  const id = `linked-${analysisHash('f1').slice(0, 12)}-passed`;
  expect(result).toStrictEqual({
    output: { findings: [{ ...finding, fact_ids: [id] }], recommendations: [] },
    facts: [
      {
        id,
        label: 'Linked evidence trials: 1 of 1 trials passed; 1 graded.',
        trial_ids: ['a'],
        outcome: 'passed',
        count: 1,
        total: 1,
        graded: 1,
      },
    ],
  });
  expect(() =>
    finalizeAnalysis(
      { findings: [{ ...finding, fact_ids: ['invented-cohort'] }], recommendations: [] },
      catalog,
    ),
  ).toThrow();
  expect(() => finalizeAnalysis({ findings: [finding], recommendations: [] }, catalog)).toThrow();
  expect(() =>
    finalizeAnalysis(
      {
        findings: [{ ...finding, trial_ids: [], evidence_ids: ['invented'] }],
        recommendations: [],
      },
      catalog,
    ),
  ).toThrow();
});

test('occurrences count distinct trials per execution, distinguish invocation from mentions, and retain missing/partial denominators', () => {
  const trials = [
    observed('a', 'execution-a', 'getUserHoldings'),
    observed('b', 'execution-a', 'exec', true),
    { ...observed('c', 'execution-a', 'exec'), trace: null },
    observed('d', 'execution-b', 'exec'),
  ];
  const patterns = [
    { id: 'actual', field: 'tool_name' as const, match: 'getUserHoldings' },
    { id: 'mention', field: 'tool_input' as const, match: 'getUserHoldings' },
  ];
  const values = measureAnalysis(trials, patterns)
    .filter((item) => item.kind === 'pattern')
    .map(
      ({
        id,
        value,
        sample_size,
        total_trials,
        complete_trials,
        partial_trials,
        missing_trials,
        matched_trial_ids,
      }) => ({
        id,
        value,
        sample_size,
        total_trials,
        complete_trials,
        partial_trials,
        missing_trials,
        matched_trial_ids,
      }),
    );
  expect(values).toStrictEqual([
    {
      id: 'actual-execution-0',
      value: 1,
      sample_size: 2,
      total_trials: 3,
      complete_trials: 1,
      partial_trials: 1,
      missing_trials: 1,
      matched_trial_ids: ['a'],
    },
    {
      id: 'mention-execution-0',
      value: 2,
      sample_size: 2,
      total_trials: 3,
      complete_trials: 1,
      partial_trials: 1,
      missing_trials: 1,
      matched_trial_ids: ['a', 'b'],
    },
    {
      id: 'actual-execution-1',
      value: 0,
      sample_size: 1,
      total_trials: 1,
      complete_trials: 1,
      partial_trials: 0,
      missing_trials: 0,
      matched_trial_ids: [],
    },
    {
      id: 'mention-execution-1',
      value: 1,
      sample_size: 1,
      total_trials: 1,
      complete_trials: 1,
      partial_trials: 0,
      missing_trials: 0,
      matched_trial_ids: ['d'],
    },
  ]);
  expect(
    measureAnalysis(trials)
      .filter((item) => item.kind === 'duration_seconds')
      .map((item) => item.value),
  ).toStrictEqual([20, 20]);
  expect(() =>
    validateMeasurementReferences(
      {
        findings: [],
        recommendations: [],
        patterns: [{ id: 'fake', field: 'tool_name', match: 'invented' }],
      },
      trials,
    ),
  ).toThrow(/does not match/u);
  expect(() =>
    validateMeasurementReferences(
      {
        findings: [],
        recommendations: [],
        patterns: [{ id: 'fake', field: 'tool_name', match: 'exec', scenario_ids: ['invented'] }],
      },
      trials,
    ),
  ).toThrow(/unknown/u);
});

test('generic status summaries are rejected before publication', () => {
  expect(() =>
    validateAnalysis(
      {
        findings: [
          {
            id: 'f',
            title: 'Completion varies between trials',
            observation: 'Some passed.',
            significance: 'Results differ.',
            support: 'interaction',
            attribution: 'unknown',
            trial_ids: ['t'],
            evidence_ids: ['e'],
            fact_ids: [],
            limitations: [],
          },
        ],
        recommendations: [],
      },
      { trial_ids: ['t'], facts: [], evidence: [] },
    ),
  ).toThrow(/specific observed behavior/u);
});
