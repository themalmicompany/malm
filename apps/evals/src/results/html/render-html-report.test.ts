import { expect, test } from 'vitest';
import { evaluationTraceArtifactSchema } from '@malm/eval-contracts';
import type { EvaluationResults } from '../read-results.ts';
import { summarizeScenarioResults } from '../../grading/shared/summarize-scenario-results.ts';
import { renderHtmlReport } from './render-html-report.ts';
import { resultReason } from './components/render-trial-summary.ts';
import { trial } from './fixtures/render-trial-summary.fixture.ts';

const results = (): EvaluationResults => {
  const summary = summarizeScenarioResults([]);
  return {
    evaluation_id: 'synthetic',
    selection: {},
    executions: [
      {
        directory: '/nonexistent-malm-report-test',
        execution_id: 'eval-test',
        name: 'Test CLI via Claude plan',
        company: {
          id: 'report-test',
          name: 'Report Test, Inc.',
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
        agents: ['provider/model-a', 'provider/model-b'].map((model) => ({
          kind: 'codex',
          model,
          auth: { kind: 'api-key', key_env: 'TEST_MODEL_KEY' },
          auth_method: 'api-key',
          summary,
        })),
        trials: [],
      },
    ],
  };
};

const render = (input = results()) => renderHtmlReport(input, '2026-01-01T00:02:00Z');

test('the report is titled with the evaluation name, not only the source', async () => {
  const output = await render();
  expect(output).toMatch(/<title>Test CLI via Claude plan — eval-test<\/title>/u);
  expect(output).toMatch(
    /<h1>Test CLI via Claude plan <span class="candidate-name">test-cli<\/span><\/h1>/u,
  );
});

test('case search is available below the pagination threshold', async () => {
  const output = await render();
  const toolbar = output.match(/class="toolbar"([\s\S]*?)class="table-wrap"/u)?.[1] ?? '';
  expect(toolbar).toMatch(/<input\b[^>]*id="search"[^>]*aria-label="Search cases"/u);
});

test('each configuration has its own harness and exact model column header', async () => {
  const output = await render();
  const headers = output.match(/<thead>([\s\S]*?)<\/thead>/u)?.[1] ?? '';
  const columns = [...headers.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gu)].map(
    (match) => match[1] ?? '',
  );

  expect(
    columns
      .filter((column) => column.includes('Codex'))
      .map((column) => ({
        harness: column.includes('Codex'),
        models: column.match(/provider\/model-[ab]/gu),
      })),
  ).toStrictEqual([
    { harness: true, models: ['provider/model-a'] },
    { harness: true, models: ['provider/model-b'] },
  ]);
  expect(headers).not.toMatch(/scope="colgroup"|colspan="2"/u);
});

test('summary includes icon counts for zero passed, failed and ungradable outcomes', async () => {
  const output = await render();
  const summary = output.match(/class="summary-row"([\s\S]*?)class="toolbar"/u)?.[1] ?? '';
  for (const outcome of ['passed', 'failed', 'ungradable']) {
    expect(summary).toMatch(new RegExp(`aria-label="0 ${outcome}"`, 'u'));
  }
  expect(summary).toMatch(/<svg\b[^>]*aria-hidden="true"/u);
  expect(summary).not.toMatch(/\d+(?:\.\d+)?%|coverage|·/iu);
  expect(summary).not.toMatch(/Automated checks|Agent expectation review/u);
  expect(summary).toMatch(/aria-label="Trial outcome details"/u);
  expect(summary).toMatch(/0 cases, 2 harness\/model configurations, 0 trials\./u);
  expect(output).toMatch(/0 failed trials/u);
});

test('summary retains nonzero error and ungraded counts', async () => {
  const input = results();
  const execution = input.executions[0];
  expect.assert(execution);
  execution.summary = summarizeScenarioResults([
    { execution_id: execution.execution_id, trial_id: 'error', result: 'error' },
    { execution_id: execution.execution_id, trial_id: 'ungraded', result: 'not_graded' },
  ]);
  const output = await render(input);
  const summary = output.match(/class="summary-row"([\s\S]*?)class="toolbar"/u)?.[1] ?? '';
  expect(summary).toMatch(/aria-label="1 errors"/u);
  expect(summary).toMatch(/aria-label="1 not graded"/u);
});

test('attribution is outside expandable execution diagnostics', async () => {
  const output = await render();
  const footer = output.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/u)?.[1] ?? '';
  const outsideDetails = footer.replaceAll(/<details\b[^>]*>[\s\S]*?<\/details>/gu, '');
  expect(outsideDetails).toMatch(/Evaluated with/u);
  expect(outsideDetails).toMatch(/aria-label="Malm"/u);
  const logo = outsideDetails.match(/<svg class="logo"[^>]*>/u)?.[0] ?? '';
  expect(logo).toContain('viewBox="0 0 700 182"');
  expect(logo).toContain('fill="currentColor"');
  expect(outsideDetails).toMatch(/<text[^>]*>malm<\/text>/u);
  expect(outsideDetails).not.toMatch(/intermesh/iu);
  // Retired intermesh wordmark outlines, not the Malm artwork.
  expect(outsideDetails).not.toContain('M 7.9926 148.0000');
  expect(output).toMatch(/aria-label="Evaluation status"\s+aria-describedby="evaluation-status"/u);
  expect(output).toMatch(/eval-test/u);
});

test('overview uses a truthful interface segment, compact tooltips and linked attribution', async () => {
  const output = await render();
  expect(output).toMatch(/aria-pressed="true">CLI</u);
  expect(output).toMatch(/disabled aria-pressed="false">MCP</u);
  expect(output).toMatch(/href="https:\/\/malmhq.com\/" class="credit"/u);
  expect(output).toMatch(/role="tooltip" id="evaluation-status"/u);
  expect(output).not.toMatch(/Evaluation diagnostics|Installed agents:|Pass rate is passed/u);
  expect(output).toMatch(/id="close-detail"[^>]*aria-label="Close case details"/u);
});

test('print and screen summarize grading errors without internal recovery instructions', async () => {
  const input = results();
  const execution = input.executions[0];
  expect.assert(execution);
  execution.status = 'running';
  execution.grading_errors = [
    'Grade for scenario-12-coding-agent-1-repeat-1 could not be saved. Preserve the evidence, check storage permissions, and retry offline grading after correcting the problem. This is not an interface failure.',
  ];
  const diagnostics = [...execution.grading_errors];
  const output = await renderHtmlReport(input, '2026-01-01T00:02:00Z');
  const context = output.match(/<section class="print-context">([\s\S]*?)<\/section>/u)?.[1] ?? '';
  expect.assert(context.includes('Execution running'));
  expect.assert(context.includes('This execution is still active. Results may change.'));
  expect.assert(context.includes('1 grade unavailable'));
  const tooltip = output.match(/id="evaluation-status">([\s\S]*?)<\/div>/u)?.[1] ?? '';
  expect(tooltip).toMatch(/1 grade unavailable/u);
  expect(output).not.toMatch(
    /could not be saved|Preserve the evidence|This is not an interface failure|scenario-12-coding-agent-1-repeat-1/u,
  );
  expect(execution.grading_errors).toStrictEqual(diagnostics);
});

test('candidate and exact model labels escape hostile HTML', async () => {
  const input = results();
  const execution = input.executions[0];
  expect.assert(execution);
  const agent = execution.agents[0];
  expect.assert(agent);
  execution.candidate.name = '<img src=x onerror="alert(1)">';
  agent.model = '<script>alert("model")</script>';
  const output = await render(input);

  expect(output).toMatch(/&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/u);
  expect(output).toMatch(/&lt;script&gt;alert\(&quot;model&quot;\)&lt;\/script&gt;/u);
  expect(output).not.toMatch(/<img src=x|<script>alert\("model"\)/u);
});

test('one report distinguishes a missing saved trace from a retained truncated trace', async () => {
  const input = results();
  const execution = input.executions[0];
  expect.assert(execution);
  const retainedTrial = trial();
  retainedTrial.trial.execution_id = execution.execution_id;
  retainedTrial.trial.trial_id = 'scenario-0-coding-agent-0-repeat-1';
  retainedTrial.trial.scenario_id = 'scenario-0';
  retainedTrial.trial.coding_agent_index = 0;
  retainedTrial.trial.repetition = 1;
  retainedTrial.trial.attempt = 1;
  retainedTrial.scenario.id = 'scenario-0';
  const missingTrial = trial();
  missingTrial.trial.execution_id = execution.execution_id;
  missingTrial.trial.trial_id = 'scenario-1-coding-agent-0-repeat-1';
  missingTrial.trial.scenario_id = 'scenario-1';
  missingTrial.trial.coding_agent_index = 0;
  missingTrial.trial.repetition = 1;
  missingTrial.trial.attempt = 1;
  missingTrial.scenario.id = 'scenario-1';
  execution.trials = [retainedTrial, missingTrial];
  execution.summary = summarizeScenarioResults([
    {
      execution_id: execution.execution_id,
      trial_id: retainedTrial.trial.trial_id,
      result: 'passed',
    },
    {
      execution_id: execution.execution_id,
      trial_id: missingTrial.trial.trial_id,
      result: 'failed',
    },
  ]);
  const retained = evaluationTraceArtifactSchema.parse({
    schema_version: '0.2.0',
    generated_at: '2026-01-01T00:02:00Z',
    evaluation_id: input.evaluation_id,
    execution_id: execution.execution_id,
    trial_id: retainedTrial.trial.trial_id,
    attempt: 1,
    scenario_id: 'scenario-0',
    environment: { working_directory: '/workspace' },
    steps: [
      {
        step_id: 1,
        source: 'agent',
        message: { kind: 'markdown', value: 'Retained step.', truncated: false },
        tool_calls: [],
        outputs: [],
      },
    ],
    truncated: true,
  });
  const output = await renderHtmlReport(input, '2026-01-01T00:02:00Z', {
    retainedTraces: [retained],
  });
  const tracePanel = (trialId: string) => {
    const start = output.indexOf(`id="${trialId}-trace"`);
    const end = output.slice(start).search(/<section class="trial-detail"|<\/template>/u);
    return start === -1 || end === -1 ? '' : output.slice(start, start + end);
  };
  const retainedPanel = tracePanel(retainedTrial.trial.trial_id);
  const missingPanel = tracePanel(missingTrial.trial.trial_id);
  expect(retainedPanel).toContain('This saved trace is truncated.');
  expect(retainedPanel).toContain('Retained step.');
  expect(missingPanel).toContain('Trace unavailable in the saved evidence.');
  expect(missingPanel).not.toContain('Retained step.');
  expect(missingPanel).not.toContain('This saved trace is truncated.');
});

test('missing grade, grader error and ungraded explanations use trial terminology', () => {
  const entry = trial();
  const missing = resultReason(entry);
  entry.grade = {
    grade_id: 'synthetic',
    grading_policy: 'independent-v1',
    execution_id: 'synthetic-execution',
    trial_id: 'synthetic-trial',
    created_at: '2026-01-01T00:00:00Z',
    grader: { name: 'synthetic', version: '1' },
    limitations: [],
    reviews: [],
    checks: { requirements: [], findings: [] },
  };
  entry.result = 'error';
  const error = resultReason(entry);
  entry.result = 'not_graded';
  expect({ missing, error, ungraded: resultReason(entry) }).toStrictEqual({
    missing: 'No grade is available for this trial.',
    error: 'The grader encountered an error while assessing this trial.',
    ungraded: 'This trial has not been graded.',
  });
});
