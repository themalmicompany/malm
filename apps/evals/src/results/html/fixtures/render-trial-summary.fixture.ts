import type { ReportTrial } from '../state/html-format.ts';
import type { Step } from './render-trial-summary.fixture.schema.ts';

export const step = (): Step => ({
  started_at: null,
  finished_at: null,
  duration_seconds: 42.5,
  usage: { input_tokens: 1200, output_tokens: 300, cache_tokens: 800, cost_usd: 0.012345 },
  failure: null,
});

export const trial = (): ReportTrial => ({
  trial: {
    trial_id: 'synthetic-trial',
    execution_id: 'synthetic-run',
    attempt: 1,
    scenario_id: 'lookup',
    coding_agent_index: 0,
    repetition: 1,
    status: 'completed',
    observed_coding_agent_version: 'synthetic-version',
  },
  grading_policy: 'independent-v1',
  judging: {
    status: 'not_required',
    advisory: false,
    completed: 0,
    required: 0,
    task_execution_id: null,
    task_finished_at: null,
    evidence_ready_at: null,
    queued_at: null,
    started_at: null,
    finished_at: null,
    message: null,
  },
  record_status: 'available',
  grade_status: 'available',
  auth_method: 'api-key',
  interruption: null,
  coding_agent: {
    kind: 'codex',
    model: 'synthetic-model',
    auth: { kind: 'api-key', key_env: 'TEST_KEY' },
  },
  scenario: { id: 'lookup', prompt: 'Find an item.', requirements: [] },
  grade: null,
  grades: [],
  result: 'passed',
  evidence: {
    preparation: null,
    harbor: {
      status: 'available',
      result: 'harbor/result.json',
      reason: null,
      failure: null,
      task_history: { status: 'available', path: 'harbor/task.json', reason: null },
      warnings: [],
      references: {},
      artifacts: [],
      coverage: { taskArtifacts: 'available', debriefArtifacts: 'available' },
      steps: {
        task: step(),
        debrief: {
          ...step(),
          duration_seconds: 999,
          usage: {
            input_tokens: 70000,
            output_tokens: 80000,
            cache_tokens: 90000,
            cost_usd: 9.876543,
          },
        },
      },
    },
  },
});

export const text = (markup: string): string =>
  markup
    .replaceAll(/<[^>]*>/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim();
