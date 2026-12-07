import { expect, test } from 'vitest';
import { summarizeScenarioResults } from '../../grading/shared/summarize-scenario-results.ts';
import { scenarioResultLabel } from '../../grading/shared/scenario-result.ts';
import type { ReportExecution, ReportTrial } from './state/html-format.ts';
import { renderScenarioTable } from './components/render-scenario-table.ts';
import { icon } from './icons.ts';
import { trial as reportTrial } from './fixtures/render-trial-summary.fixture.ts';

const agent: ReportTrial['coding_agent'] = {
  kind: 'codex',
  model: 'test-model',
  auth: { kind: 'api-key', key_env: 'TEST_MODEL_KEY' },
};

const trial = (result: ReportTrial['result'], repetition = 1): ReportTrial => ({
  trial: {
    trial_id: `trial-${String(repetition)}`,
    execution_id: 'eval-test',
    attempt: 1,
    scenario_id: 'list-items',
    coding_agent_index: 0,
    repetition,
    status: 'completed',
  },
  grading_policy: 'independent-v1',
  judging: reportTrial().judging,
  record_status: 'available',
  grade_status: 'available',
  auth_method: 'api-key',
  interruption: null,
  coding_agent: agent,
  scenario: { id: 'list-items', prompt: 'List the items.', requirements: [] },
  grade: null,
  grades: [],
  result,
  evidence: {
    preparation: null,
    harbor: { status: 'unavailable', reason: 'No runtime directory was recorded.' },
  },
});

const execution = (trials: ReportTrial[]): ReportExecution => {
  const summary = summarizeScenarioResults(
    trials.map((entry) => ({ ...entry.trial, result: entry.result })),
  );
  return {
    directory: '/synthetic/eval-test',
    execution_id: 'eval-test',
    name: 'Table test evaluation',
    company: {
      id: 'table-test',
      name: 'Table Test, Inc.',
      logo_url: 'https://example.test/logo.svg',
      product: { id: 'test-cli', name: 'Test CLI' },
    },
    status: 'completed',
    created_at: '2026-01-01T00:00:00Z',
    finished_at: '2026-01-01T00:01:00Z',
    failure: null,
    finalization_errors: [],
    grading_errors: [],
    report: { status: 'missing', path: 'results/report.html' },
    interface: 'cli',
    candidate: { kind: 'cli', name: 'test-cli' },
    runtime: {
      kind: 'docker',
      image: 'test-image',
      image_id: `sha256:${'0'.repeat(64)}`,
      platform: 'linux/amd64',
      agent_installations: ['codex'],
      working_directory: '/workspace',
    },
    summary,
    agents: [{ ...agent, auth_method: 'api-key', summary }],
    trials,
  };
};

for (const result of ['passed', 'failed'] as const) {
  test(`a single ${result} repetition uses an accessible icon and details action`, () => {
    const entry = trial(result);
    const { rows, groups } = renderScenarioTable(execution([entry]));
    const content = rows.match(/<button\b[^>]*>([\s\S]*?)<\/button>/u)?.[1] ?? '';

    expect(rows).toMatch(new RegExp(`aria-label="[^"]*${scenarioResultLabel[result]}`, 'u'));
    expect(content).toMatch(/<svg\b[^>]*aria-hidden="true"/u);
    expect(content).toMatch(/>View details</u);
    expect(content.replaceAll(/<[^>]*>/gu, '')).not.toMatch(/Passed|Failed|\d+%/u);
    expect(groups).toStrictEqual([
      { id: 'case-0-0', title: 'list-items — codex / test-model', trials: [entry] },
    ]);
  });
}

test('a passed outcome retains its check even when execution has a separate issue', () => {
  const entry = trial('passed');
  entry.record_status = 'unavailable';
  const { rows } = renderScenarioTable(execution([entry]));
  expect.assert(
    rows.includes(`<span class="result-value">${icon('Check')}${icon('WarningCircle')}</span>`),
  );
});

test('ungradable, error and not-graded outcomes use distinct symbols', () => {
  const symbols = (['ungradable', 'error', 'not_graded'] as const).map((result) => {
    const { rows } = renderScenarioTable(execution([trial(result)]));
    return rows.match(/<span class="result-value">(.*?)<\/span>/u)?.[1];
  });
  expect(symbols).toStrictEqual([icon('Question'), icon('WarningCircle'), icon('Info')]);
});

test('repetitions score graded trials while retaining every outcome in the accessible label', () => {
  const results = ['passed', 'passed', 'failed', 'ungradable', 'error', 'not_graded'] as const;
  const { rows } = renderScenarioTable(
    execution(results.map((result, index) => trial(result, index + 1))),
  );
  const content = rows.match(/<button\b[^>]*>([\s\S]*?)<\/button>/u)?.[1] ?? '';

  const label = rows.match(/aria-label="([^"]*)"/u)?.[1] ?? '';
  expect(label.match(/\d+ (?:passed|failed|ungradable|errors|not graded)/gu)).toStrictEqual([
    '2 passed',
    '1 failed',
    '1 ungradable',
    '1 errors',
    '1 not graded',
  ]);
  expect(content).toMatch(/67%/u);
  expect(content).toMatch(/2\/3 passed/u);
  expect(content).not.toMatch(/·/u);
});

test('repetitions with no graded outcomes have no percentage', () => {
  const { rows } = renderScenarioTable(execution([trial('ungradable', 2), trial('not_graded', 7)]));
  expect(rows).toMatch(/No graded trials/u);
  expect(rows).not.toMatch(/\d+%/u);
});

test('repeated outcomes distinguish passing, failing, mixed and incomplete groups', () => {
  const cases: [ReportTrial['result'][], string][] = [
    [['passed', 'passed'], 'pass'],
    [['failed', 'failed'], 'fail'],
    [['passed', 'failed'], 'issue'],
    [['passed', 'not_graded'], 'issue'],
    [['ungradable', 'error'], 'issue'],
  ];
  expect(
    cases.map(([results]) => {
      const { rows } = renderScenarioTable(
        execution(results.map((result, index) => trial(result, index + 1))),
      );
      return rows.match(/class="scenario-result ([^"]+)"/u)?.[1];
    }),
  ).toStrictEqual(cases.map(([, style]) => style));
});

test('the matrix trial picker retains recorded identifiers, order and unavailable trials', () => {
  const entries = [trial('failed', 2), trial('not_graded', 7)];
  const { rows } = renderScenarioTable(execution(entries));
  expect(rows).toMatch(/popovertarget="case-0-0-attempts"/u);
  expect(
    [...rows.matchAll(/data-open-attempt="([^"]*)"/gu)].map((match) => match[1]),
  ).toStrictEqual(['trial-2', 'trial-7']);
  expect(rows).toMatch(/aria-label="Choose trial"/u);
  expect(rows).toMatch(/Trial 2/u);
  expect(rows).toMatch(/Trial 7/u);
  expect(rows).toMatch(/Not graded/u);
});

for (const result of ['ungradable', 'error', 'not_graded'] as const) {
  test(`${result} remains an accessible issue state`, () => {
    const entry = trial(result);
    entry.record_status = 'unavailable';
    entry.grade_status = 'unavailable';
    const { rows } = renderScenarioTable(execution([entry]));

    expect(rows).toMatch(/class="scenario-result issue"/u);
    expect(rows).toMatch(new RegExp(`aria-label="[^"]*${scenarioResultLabel[result]}`, 'u'));
    expect(rows).toMatch(/data-calls="Unavailable" data-time="Unavailable"/u);
    expect(rows).toMatch(/data-filters="execution"/u);
  });
}

test('an agent with no repetitions remains incomplete and reports missing metrics', () => {
  const input = execution([trial('passed')]);
  input.agents.push({
    ...agent,
    auth_method: 'api-key',
    summary: summarizeScenarioResults([]),
  });
  const { rows, groups } = renderScenarioTable(input);

  expect(rows).toMatch(/class="scenario-result incomplete"/u);
  expect(rows).toMatch(
    /data-result="Not graded" data-calls="Unavailable" data-time="Unavailable"/u,
  );
  expect(groups[1]).toStrictEqual({
    id: 'case-0-1',
    title: 'list-items — codex / test-model',
    trials: [],
  });
});
