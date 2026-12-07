import { summarizeScenarioResults } from '../../../grading/shared/summarize-scenario-results.ts';
import type { EvaluationResults } from '../../read-results.ts';

export const evaluationResults = (): EvaluationResults => {
  const summary = summarizeScenarioResults([
    { execution_id: 'eval-test', trial_id: 'scenario-0-coding-agent-0-repeat-1', result: 'passed' },
  ]);
  return {
    evaluation_id: 'inventory-cli-workflows',
    selection: { execution_id: 'eval-test' },
    executions: [
      {
        directory: '/Users/example/.malm/evaluations/inventory/executions/eval-test',
        execution_id: 'eval-test',
        name: 'Inventory evaluation',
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
        report: {
          status: 'available',
          path: '/Users/example/.malm/evaluations/inventory/executions/eval-test/results/report.html',
          generated_at: '2026-09-22T10:02:00.000Z',
        },
        interface: 'cli',
        candidate: { kind: 'cli', name: 'inventory-cli', version: '1.2.3', sha256: 'a'.repeat(64) },
        runtime: {
          kind: 'docker',
          image: 'malm-eval:test',
          image_id: `sha256:${'b'.repeat(64)}`,
          platform: 'linux/amd64',
          agent_installations: ['codex 1.0.0'],
          working_directory: '/workspace',
        },
        summary,
        agents: [
          {
            kind: 'codex',
            model: 'test/model',
            auth: { kind: 'api-key', key_env: 'TEST_MODEL_KEY' },
            auth_method: 'api-key',
            summary,
          },
        ],
        trials: [
          {
            trial: {
              trial_id: 'scenario-0-coding-agent-0-repeat-1',
              execution_id: 'eval-test',
              attempt: 1,
              scenario_id: 'list-items',
              coding_agent_index: 0,
              repetition: 1,
              status: 'completed',
              started_at: '2026-09-22T10:00:10.000Z',
              finished_at: '2026-09-22T10:00:50.000Z',
              harbor_directory: '/Users/example/private-harbor-evidence',
              observed_coding_agent_version: 'codex 1.0.0',
            },
            grading_policy: 'independent-v1',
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
            record_status: 'available',
            coding_agent: {
              kind: 'codex',
              model: 'test/model',
              auth: { kind: 'api-key', key_env: 'TEST_MODEL_KEY' },
            },
            auth_method: 'api-key',
            interruption: null,
            scenario: {
              id: 'list-items',
              prompt: 'List private inventory data.',
              requirements: [
                {
                  id: 'list-succeeds',
                  kind: 'cli',
                  match: { any_of: [{ prefix: ['inventory', 'list'] }] },
                  expect: { exit_code: 0 },
                },
              ],
              expectations: [
                { id: 'answer-complete', text: 'The answer covers the requested scope.' },
              ],
            },
            grade: {
              grade_id: '00000000-0000-4000-8000-000000000001',
              grading_policy: 'independent-v1',
              execution_id: 'eval-test',
              trial_id: 'scenario-0-coding-agent-0-repeat-1',
              created_at: '2026-09-22T10:01:10.000Z',
              grader: { name: 'malm', version: '1' },
              checks: {
                requirements: [
                  {
                    id: 'list-succeeds',
                    kind: 'cli',
                    match: { any_of: [{ prefix: ['inventory', 'list'] }] },
                    expect: { exit_code: 0 },
                  },
                ],
                findings: [
                  {
                    requirement_id: 'list-succeeds',
                    verdict: 'pass',
                    observation: { output: { path: '/Users/example/private-output.json' } },
                    explanation: 'The recorded command completed successfully.',
                    evidence: [{ path: 'evidence/private.json', pointer: '/calls/0' }],
                  },
                ],
              },
              reviews: [
                {
                  expectation_id: 'answer-complete',
                  expectation: 'The answer covers the requested scope.',
                  grade: 'passed',
                  explanation: 'The final answer covered the requested scope.',
                  supporting_interaction: 'The agent summarized all returned items.',
                  evidence: [{ path: 'evidence/private-review.json' }],
                  attribution: 'independent_judge',
                  judgment: {
                    path: 'judgments/review.json',
                    sha256: 'c'.repeat(64),
                    judgment_id: '00000000-0000-4000-8000-000000000002',
                    attempt_id: '00000000-0000-4000-8000-000000000003',
                  },
                },
              ],
              limitations: ['The source contained only the current page.'],
            },
            grades: [],
            result: 'passed',
            grade_status: 'available',
            evidence: {
              preparation: null,
              harbor: { status: 'unavailable', reason: 'Not needed for this fixture.' },
              debrief: {
                status: 'available',
                attribution: 'agent_reported',
                reference: { path: 'evidence/private-debrief.json', pointer: '/message' },
                data: {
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
            },
          },
        ],
      },
    ],
  };
};
