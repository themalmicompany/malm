import { evaluationResultsArtifactSchema } from '@malm/eval-contracts';
import { config as fixtureConfig } from '../../../apps/evals/src/execution/rerun.fixture.ts';

export const trialId = 'scenario-0-coding-agent-0-repeat-1';

/** A completed one-trial results artifact for the execution a report publishes. */
export const resultsArtifact = (evaluationId: string, executionId: string) =>
  evaluationResultsArtifactSchema.parse({
    schema_version: '0.4.0',
    generated_at: '2026-11-26T00:00:00.000Z',
    evaluation_id: evaluationId,
    execution: {
      execution_id: executionId,
      company: fixtureConfig.company,
      status: 'completed',
      created_at: '2026-11-26T00:00:00.000Z',
      finished_at: '2026-11-26T00:01:00.000Z',
      failure: null,
      finalization_errors: [],
      grading_errors: [],
      interface: 'mcp',
      candidate: { kind: 'mcp-http', name: 'inventory' },
      summary: {
        passed: 1,
        failed: 0,
        ungradable: 0,
        errors: 0,
        not_graded: 0,
        total: 1,
        graded: 1,
        pass_rate: 100,
        coverage: 100,
      },
      coding_agents: [],
      scenarios: [{ id: 'scenario-0', task: 'List items.' }],
      trials: [
        {
          trial_id: trialId,
          attempt: 1,
          scenario_id: 'scenario-0',
          repetition: 1,
          execution_status: 'completed',
          coding_agent: 'codex',
          model: 'model-a',
          auth_method: 'api-key',
          result: 'passed',
          grade_status: 'available',
          trace: { status: 'unavailable' },
          findings: [],
          reviews: [],
          limitations: [],
          feedback: null,
        },
      ],
    },
    report: 'report.html',
  });
