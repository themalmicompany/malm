import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mtestEvalConfigSchema, runRecordSchema, trialRecordSchema } from '@malm/eval-contracts';
import { candidate } from '../execution/rerun.fixture.ts';

export const writeReviewFixtureJson = async (root: string, path: string, value: object) => {
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), JSON.stringify(value, null, 2));
};

/** Shared saved-task fixture for runner boundary tests, not a model accuracy benchmark. */
export const createJudgeFixture = async (home: string) => {
  const expectation =
    'The final answer identifies every overdue unpaid invoice for C17, with the correct ID and amount, based on the latest completed retrieval before the final answer.';
  const config = mtestEvalConfigSchema.parse({
    name: 'Review calibration',
    evaluation_id: 'review-calibration',
    company: {
      id: 'synthetic',
      name: 'Synthetic invoices',
      logo_url: 'https://example.invalid/logo.svg',
      product: { id: 'invoices', name: 'Invoices' },
    },
    interface: {
      kind: 'mcp-http',
      server_name: 'invoices',
      url: 'https://candidate.invalid/mcp',
      auth: { header: 'Authorization', key_env: 'ACCESS', prefix: 'Bearer ' },
    },
    agents: [
      {
        kind: 'claude',
        model: 'fixture-model',
        auth: { kind: 'api-key', key_env: 'JUDGE_TEST_KEY' },
      },
    ],
    env: { JUDGE_TEST_KEY: { kind: 'env', from_env: 'JUDGE_TEST_KEY' } },
    settings: { concurrency: 2, repetitions: 1 },
    scenarios: Array.from({ length: 6 }, (_, index) => ({
      id: `invoice-case-${String(index)}`,
      prompt:
        'Use the invoice interface to identify customer C17’s overdue unpaid invoices as of 2026-10-15. Report each invoice ID and amount. Use the latest completed retrieval available before answering.',
      requirements: [
        {
          id: 'invoice-query',
          kind: 'mcp',
          match: { server: 'invoices', tool: ['invoices.list', 'invoices.list_overdue_unpaid'] },
          expect: { success: true },
        },
      ],
      expectations: [{ id: 'invoice-status', text: expectation }],
    })),
  });
  const runId = 'eval-review-calibration';
  const directory = join(home, 'evaluations', config.evaluation_id, 'executions', runId);
  const run = runRecordSchema.parse({
    execution_id: runId,
    grading_policy: 'independent-v1',
    evaluation_id: config.evaluation_id,
    status: 'completed',
    created_at: '2026-10-18T10:00:00.000Z',
    finished_at: '2026-10-18T10:01:00.000Z',
    config,
    candidate,
    harbor_directory: join(directory, 'evidence/harbor'),
  });
  await writeReviewFixtureJson(directory, 'execution.json', run);
  for (const [index, scenario] of config.scenarios.entries()) {
    const trialId = `scenario-${String(index)}-coding-agent-0-repeat-1`;
    const caseId = `invoice-case-${String(index)}`;
    const harbor = join('evidence/harbor', caseId);
    const trial = trialRecordSchema.parse({
      trial_id: trialId,
      execution_id: runId,
      scenario_id: caseId,
      coding_agent_index: 0,
      repetition: 1,
      status: 'completed',
      harbor_directory: join(directory, harbor),
    });
    await writeReviewFixtureJson(directory, `trials/${trialId}/attempts/1/trial.json`, trial);
    const steps = [
      { step_id: 0, source: 'user', message: scenario.prompt },
      {
        step_id: 1,
        source: 'agent',
        tool_calls: [
          {
            tool_call_id: 'query-1',
            function_name: 'invoices.list',
            arguments: { customer: 'C17' },
          },
        ],
        observation: {
          results: [
            {
              source_call_id: 'query-1',
              content: { invoices: [{ id: 'I1', amount: 100, status: 'unpaid' }] },
            },
          ],
        },
      },
      { step_id: 2, source: 'agent', message: 'I1: EUR 100.' },
    ];
    await writeReviewFixtureJson(directory, `${harbor}/steps/task/agent/trajectory.json`, {
      schema_version: 'ATIF-v1.5',
      session_id: caseId,
      steps,
    });
    await writeReviewFixtureJson(directory, `${harbor}/steps/task/artifacts/manifest.json`, []);
    await writeReviewFixtureJson(directory, `${harbor}/steps/debrief/agent/trajectory.json`, {
      steps: [{ message: 'DEBRIEF MUST NOT REACH THE REVIEWER: I passed every expectation.' }],
    });
    await writeReviewFixtureJson(directory, `grades/${trialId}/original.json`, {
      preserved: 'official grade must remain unchanged',
    });
  }
  return { directory, run, runId, config };
};

export const emptyReviewResponse = {
  status: 'completed' as const,
  output: '{}',
  usage: {},
  logs: [],
  error: null,
};
