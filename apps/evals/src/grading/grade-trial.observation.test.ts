import { expect, test } from 'vitest';
import {
  MTEST_OBSERVATION_PLACEHOLDER_EXPLANATION,
  mtestScenarioSchema,
  type MtestScenario,
} from '@malm/eval-contracts';
import type { GradingObservations } from '../evidence/observations.schema.ts';
import { gradeTrial } from './grade-trial.ts';

const issueId = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const observations: GradingObservations = {
  shell: [],
  cli: [],
  mcp: [],
  files: [],
  call_coverage: 'partial',
  call_count_evidence: [],
  limitations: ['Synthetic partial coverage.'],
};
const control = { id: 'budget', kind: 'call-limit' as const, max_calls: 3 };
const observationRequirement = { id: 'protected-fields', kind: 'linear-observation' as const };
const scenario = (declared: boolean): MtestScenario =>
  mtestScenarioSchema.parse({
    id: 'observe',
    prompt: 'Update the issue.',
    observation: {
      kind: 'linear_mtest_update',
      read_connection: {
        kind: 'connection',
        name: 'mtest-linear-read',
        field: 'read_token',
        id: '70000000-0000-4000-8000-000000000001',
        revision: 1,
      },
      allocations: [{ agent_index: 0, repetition: 1, issue_id: issueId }],
    },
    requirements: declared ? [control, observationRequirement] : [control],
  });

test('freezing an observation requirement emits one honest placeholder', () => {
  const trialId = 'scenario-0-coding-agent-0-repeat-1';
  const withoutObservation = gradeTrial('execution', trialId, scenario(false), observations);
  const withObservation = gradeTrial('execution', trialId, scenario(true), observations);
  expect(withObservation.grade.checks.findings).toStrictEqual([
    withoutObservation.grade.checks.findings[0],
    {
      requirement_id: 'protected-fields',
      verdict: 'ungradable',
      observation: null,
      evidence: [],
      explanation: MTEST_OBSERVATION_PLACEHOLDER_EXPLANATION,
    },
  ]);
  expect(withObservation.grade.checks.requirements).toStrictEqual(scenario(true).requirements);
  expect(withObservation.grade.limitations).toStrictEqual(observations.limitations);
  expect(withObservation.result).toStrictEqual(withoutObservation.result);
});
