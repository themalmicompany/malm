import { expect, test } from 'vitest';
import { summarizeScenarioResults } from '../../grading/shared/summarize-scenario-results.ts';
import type { ReportExecution, ReportTrial } from './state/html-format.ts';
import { renderScenarioTable } from './components/render-scenario-table.ts';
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
