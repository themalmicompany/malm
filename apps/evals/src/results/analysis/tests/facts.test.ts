import { expect, test } from 'vitest';
import { analystResponseSchema } from '@malm/eval-contracts';
import { buildAnalysisFacts, buildAnalysisTakeaway } from '../input/facts.ts';
import { validateAnalysis } from '../input/validate.ts';
import { loadAnalystSettings } from '../settings.ts';

test('analyst schemas use the JSON Schema dialect accepted by the pinned reviewer CLI', () => {
  const settings = loadAnalystSettings({ kind: 'claude', model: 'fixture-model' });
  expect(settings.schema.$schema).toStrictEqual('http://json-schema.org/draft-07/schema#');
});

test('facts preserve graded and scheduled denominators without double-counting checks', () => {
  const trials = [
    { trial_id: 't1', execution_id: 'eval-test', scenario_id: 'lookup', result: 'passed' as const },
    { trial_id: 't2', execution_id: 'eval-test', scenario_id: 'lookup', result: 'failed' as const },
    {
      trial_id: 't3',
      execution_id: 'eval-test',
      scenario_id: 'lookup',
      result: 'not_graded' as const,
    },
  ];
  expect(buildAnalysisTakeaway(trials)).toStrictEqual({
    text: '2 of 3 trials graded; 1 unresolved.',
    outcome: 'incomplete',
    trial_ids: ['t1', 't2', 't3'],
  });
  const fact = buildAnalysisFacts(trials)[0];
  expect(fact).toStrictEqual({
    id: 'fact-0-passed',
    label: 'All trials: 1 of 3 trials passed; 2 graded.',
    trial_ids: ['t1', 't2', 't3'],
    outcome: 'passed',
    count: 1,
    total: 3,
    graded: 2,
  });
  const firstTrial = trials[0];
  expect.assert(firstTrial);
  expect(() => buildAnalysisFacts([...trials, firstTrial])).toThrow(/appears twice/u);
  expect(buildAnalysisTakeaway([])).toStrictEqual({
    text: 'No trials recorded.',
    outcome: 'incomplete',
    trial_ids: [],
  });
});

test('model output cannot invent metrics, support or evidence scope; useful item counts are not capped', () => {
  const evidence = {
    id: 'e1',
    trial_id: 't1',
    grade_id: null,
    kind: 'trace' as const,
    support: 'interaction' as const,
    locator: 'step/1',
    source_sha256: 'a'.repeat(64),
    excerpt: 'The agent chose crawl.',
    truncated: false,
  };
  const fact = buildAnalysisFacts([
    { trial_id: 't1', execution_id: 'eval-test', scenario_id: 'lookup', result: 'failed' as const },
  ])[0];
  expect.assert(fact);
  const finding = {
    id: 'f1',
    title: 'Tool choice',
    observation: 'The agent chose crawl.',
    significance: 'The task asked for one page.',
    support: 'interaction',
    attribution: 'interface',
    trial_ids: ['t1'],
    evidence_ids: ['e1'],
    fact_ids: [fact.id],
    limitations: [],
  };
  const output = {
    findings: [finding],
    recommendations: [
      {
        id: 'r1',
        title: 'Clarify tool guidance',
        finding_ids: ['f1'],
        kind: 'product_experiment',
        proposed_change: 'Explain when to use scrape.',
        rationale: 'The current choice missed the task.',
        validation: 'Rerun the same task and compare tool choice.',
      },
    ],
  };
  const catalog = { trial_ids: ['t1'], facts: [fact], evidence: [evidence] };
  expect(validateAnalysis(output, catalog)).toStrictEqual(output);
  expect(() =>
    validateAnalysis(
      { ...output, findings: [{ ...finding, support: 'recorded_result' }] },
      {
        ...catalog,
        evidence: [{ ...evidence, kind: 'result', support: 'recorded_result' }],
      },
    ),
  ).toThrow(/Outcome-only summaries/u);
  for (const patch of [
    { count: 999 },
    { evidence_ids: ['invented'] },
    { trial_ids: ['t2'] },
    { support: 'recorded_result' },
    { fact_ids: ['invented'] },
  ]) {
    expect(() =>
      validateAnalysis({ ...output, findings: [{ ...finding, ...patch }] }, catalog),
    ).toThrow();
  }
  expect(() =>
    validateAnalysis(
      {
        ...output,
        recommendations: [{ ...output.recommendations[0], finding_ids: ['missing'] }],
      },
      catalog,
    ),
  ).toThrow();
  const many = {
    findings: Array.from({ length: 5 }, (_, index) => ({ ...finding, id: `f${String(index)}` })),
    recommendations: [],
  };
  expect(validateAnalysis(many, catalog)).toStrictEqual(many);
  const response = { ...output, findings: [{ ...finding, fact_ids: [], trial_ids: [] }] };
  expect(analystResponseSchema.parse(response)).toStrictEqual(response);
  expect(() =>
    analystResponseSchema.parse({
      ...response,
      recommendations: [{ ...output.recommendations[0], finding_ids: ['f1', 'f2'] }],
    }),
  ).toThrow();
  const recommendations = Array.from({ length: 7 }, (_, index) => ({
    ...output.recommendations[0],
    id: `r${String(index)}`,
  }));
  expect(
    analystResponseSchema.parse({ ...response, recommendations }).recommendations,
  ).toStrictEqual(recommendations);
});
