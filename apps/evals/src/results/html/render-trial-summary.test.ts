import { expect, test } from 'vitest';
import { renderTrialSummary } from './components/render-trial-summary.ts';
import { renderTrialDetails } from './components/render-trial-details.ts';
import { step, text, trial } from './fixtures/render-trial-summary.fixture.ts';

test('task usage is expanded, excludes debrief usage, and leaves header metadata out of the sidebar', () => {
  const markup = renderTrialSummary(trial());
  const content = text(markup);
  expect(markup).not.toMatch(/<details\b/iu);
  expect(content).toMatch(/Total tokens\s+1,?500/iu);
  expect(content).toMatch(/Input(?: tokens)?\s+1,?200/iu);
  expect(content).toMatch(/Output(?: tokens)?\s+300/iu);
  expect(content).toMatch(/Cache(?:d)?(?: tokens)?\s+800/iu);
  expect(content).not.toMatch(/Cost \(USD\)|Task time|Automated checks|Agent expectation review/u);
  expect(content).not.toMatch(/70,?000|80,?000|90,?000|999|9\.876543/u);
});

test('missing task measurements remain Unavailable rather than zero or debrief values', () => {
  const entry = trial();
  expect.assert('steps' in entry.evidence.harbor);
  entry.evidence.harbor.steps.task = {
    ...step(),
    duration_seconds: null,
    usage: { input_tokens: null, output_tokens: null, cache_tokens: null, cost_usd: null },
  };
  const content = text(renderTrialSummary(entry));
  for (const label of [
    'Total tokens',
    'Input(?: tokens)?',
    'Output(?: tokens)?',
    'Cache(?:d)?(?: tokens)?',
  ]) {
    expect(content).toMatch(new RegExp(`${label}\\s+Unavailable`, 'iu'));
  }
  expect(content).not.toMatch(/\$0|70,?000|80,?000|90,?000|999/u);
});

test('partial token measurements do not establish a total', () => {
  const entry = trial();
  expect.assert('steps' in entry.evidence.harbor);
  expect.assert(entry.evidence.harbor.steps.task);
  entry.evidence.harbor.steps.task.usage.output_tokens = null;
  expect(text(renderTrialSummary(entry))).toMatch(/Total tokens\s+Unavailable/iu);
});

test('interface call counts distinguish complete, partial and unavailable coverage', () => {
  const entry = trial();
  entry.scenario.requirements = [{ id: 'budget', kind: 'call-limit', max_calls: 3 }];
  entry.grade = {
    grade_id: 'synthetic',
    grading_policy: 'independent-v1',
    execution_id: 'synthetic-run',
    trial_id: 'synthetic-trial',
    created_at: '2026-01-01T00:00:00Z',
    grader: { name: 'synthetic', version: '1' },
    limitations: [],
    reviews: [],
    checks: { requirements: entry.scenario.requirements, findings: [] },
  };
  const values = ['complete', 'partial', 'unavailable'].map((coverage) => {
    expect.assert(entry.grade);
    entry.grade.checks.findings = [
      {
        requirement_id: 'budget',
        verdict: 'ungradable',
        explanation: 'Recorded coverage',
        evidence: [],
        observation: { confirmed_calls: 0, max_calls: 3, coverage },
      },
    ];
    return renderTrialSummary(entry).match(/<dt>Interface calls<\/dt><dd>(.*?)<\/dd>/u)?.[1];
  });
  expect(values).toStrictEqual(['0', '0 or more', 'Unavailable']);
});

test('cost is Not measured when no usage was recorded, and kept when it was', () => {
  const costOf = (usage: { input_tokens: number; output_tokens: number; cost_usd: number }) => {
    const entry = trial();
    expect.assert('steps' in entry.evidence.harbor);
    expect.assert(entry.evidence.harbor.steps.task);
    entry.evidence.harbor.steps.task.usage = { ...usage, cache_tokens: 0 };
    const markup = renderTrialDetails('/synthetic', entry, {
      evaluationId: 'synthetic-evaluation',
      candidateName: 'Inventory',
      interface: 'mcp',
      harnessLogo: '',
      trace: '',
    });
    return /Cost \(USD\)<\/span><p class="mono">([^<]*)</u.exec(markup)?.[1];
  };
  expect(costOf({ input_tokens: 0, output_tokens: 0, cost_usd: 0 })).toBe('Not measured');
  expect(costOf({ input_tokens: 32257, output_tokens: 124, cost_usd: 0.0676 })).toBe('$0.0676');
});
