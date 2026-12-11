import { expect, test } from 'vitest';
import { summarizeScenarioResults } from '../../../grading/shared/summarize-scenario-results.ts';
import { toEvaluationResultsArtifact } from './evaluation-results.ts';
import { evaluationResults } from './evaluation-results.fixture.ts';

test('result artifacts retain outcomes and feedback without private paths or raw observations', () => {
  const expectedSummary = summarizeScenarioResults([
    { execution_id: 'eval-test', trial_id: 'scenario-0-coding-agent-0-repeat-1', result: 'passed' },
  ]);
  const artifact = toEvaluationResultsArtifact(evaluationResults(), '2026-09-22T10:03:00.000Z');
  expect(artifact).toStrictEqual({
    schema_version: '0.4.0',
    generated_at: '2026-09-22T10:03:00.000Z',
    evaluation_id: 'inventory-cli-workflows',
    execution: {
      execution_id: 'eval-test',
      company: {
        id: 'inventory',
        name: 'Inventory, Inc.',
        logo_url: 'https://inventory.example/logo.svg',
        product: { id: 'inventory-cli', name: 'Inventory CLI' },
      },
      status: 'completed',
      created_at: '2026-09-22T10:00:00.000Z',
      finished_at: '2026-09-22T10:01:00.000Z',
      failure: null,
      finalization_errors: [],
      grading_errors: [],
      interface: 'cli',
      candidate: { kind: 'cli', name: 'inventory-cli', version: '1.2.3', sha256: 'a'.repeat(64) },
      summary: expectedSummary,
      coding_agents: [
        {
          coding_agent: 'codex',
          model: 'test/model',
          auth_method: 'api-key',
          summary: expectedSummary,
        },
      ],
      scenarios: [{ id: 'list-items', task: 'List private inventory data.' }],
      trials: [
        {
          trial_id: 'scenario-0-coding-agent-0-repeat-1',
          attempt: 1,
          scenario_id: 'list-items',
          repetition: 1,
          execution_status: 'completed',
          started_at: '2026-09-22T10:00:10.000Z',
          finished_at: '2026-09-22T10:00:50.000Z',
          coding_agent: 'codex',
          model: 'test/model',
          auth_method: 'api-key',
          coding_agent_version: 'codex 1.0.0',
          result: 'passed',
          grade_status: 'available',
          judging: {
            status: 'completed',
            advisory: false,
            completed: 1,
            required: 1,
            task_execution_id: null,
            task_finished_at: null,
            evidence_ready_at: null,
            queued_at: null,
            started_at: null,
            finished_at: null,
            message: null,
          },
          grading: {
            policy: 'independent-v1',
            task_execution_id: null,
            task_outcome: null,
            evidence_sha256: null,
            checks_sha256: null,
          },
          trace: { status: 'unavailable' },
          findings: [
            {
              requirement_id: 'list-succeeds',
              verdict: 'pass',
              explanation: 'The recorded command completed successfully.',
            },
          ],
          reviews: [
            {
              expectation_id: 'answer-complete',
              grade: 'passed',
              explanation: 'The final answer covered the requested scope.',
              supporting_interaction: 'The agent summarized all returned items.',
              attribution: 'independent_judge',
              judgment: {
                sha256: 'c'.repeat(64),
                judgment_id: '00000000-0000-4000-8000-000000000002',
                attempt_id: '00000000-0000-4000-8000-000000000003',
              },
            },
          ],
          limitations: ['The source contained only the current page.'],
          feedback: {
            attribution: 'agent_reported',
            interface_usage: { used: true, explanation: 'The CLI completed the task.' },
            friction: [
              {
                interaction: 'inventory list',
                observation: 'Pagination required another call.',
                impact: 'The task took one extra step.',
                suggested_improvement: 'Expose the total page count.',
              },
            ],
            helpful: [
              {
                interaction: 'inventory list --json',
                observation: 'The response was structured.',
                benefit: 'The items were easy to summarize.',
              },
            ],
          },
        },
      ],
    },
    report: 'report.html',
  });
  expect(JSON.stringify(artifact)).not.toMatch(/Users\/example|private-output|private-debrief/u);
});

test('a plugin result artifact records where the plugin came from and the digest of what loaded', () => {
  const results = evaluationResults();
  const source = {
    kind: 'marketplace' as const,
    marketplace: {
      kind: 'claude' as const,
      url: 'https://github.com/example/plugins.git',
      revision: 'b'.repeat(40),
    },
    plugin: 'inventory',
    version: '1.2.3',
  };
  const candidate = {
    kind: 'plugin' as const,
    format: 'claude' as const,
    components: { kind: 'plugin' as const, skills: ['inventory'], mcp_servers: [], extensions: [] },
    source,
    name: 'inventory',
    version: '1.2.3',
    sha256: 'a'.repeat(64),
    commit: 'b'.repeat(40),
  };
  const artifact = toEvaluationResultsArtifact(
    {
      ...results,
      executions: results.executions.map((execution) => ({ ...execution, candidate })),
    },
    '2026-09-22T10:03:00.000Z',
  );
  expect(artifact.execution.candidate).toStrictEqual(candidate);
});
