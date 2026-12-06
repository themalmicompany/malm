import { expect, test } from 'vitest';
import { gradeSchema, mtestScenarioSchema } from '@malm/eval-contracts';
import { observationDocumentReferences } from './observation-documents.ts';

const scenario = mtestScenarioSchema.parse({
  id: 'scenario-0',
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
    allocations: [
      {
        agent_index: 0,
        repetition: 1,
        issue_id: '08b9022e-c2a9-4777-9673-02fd3179ca57',
      },
    ],
  },
  requirements: [
    { id: 'budget', kind: 'call-limit', max_calls: 3 },
    { id: 'protected-fields', kind: 'linear-observation' },
  ],
});
const grade = gradeSchema.parse({
  grade_id: '77777777-7777-4777-8777-777777777777',
  execution_id: 'observation-execution',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  created_at: '2026-11-01T12:10:00.000Z',
  grader: { name: 'independent-interface-checks', version: '1.0.0' },
  grading_policy: 'independent-v1',
  checks: {
    requirements: scenario.requirements,
    findings: [
      {
        requirement_id: 'budget',
        verdict: 'ungradable',
        observation: null,
        evidence: [{ path: 'judgments/trial/evidence/task.json' }],
        explanation: 'Synthetic partial coverage.',
      },
      {
        requirement_id: 'protected-fields',
        verdict: 'pass',
        observation: null,
        evidence: [
          { path: 'judgments/trial/evidence/controller-observation/before.json' },
          { path: 'judgments/trial/evidence/controller-observation/after.json' },
        ],
        explanation: 'Only the issue title and update time changed.',
      },
    ],
  },
  reviews: [],
  limitations: [],
});

test('only the cited observation receipts become analysis documents', () => {
  expect(observationDocumentReferences(scenario, grade)).toStrictEqual([
    'judgments/trial/evidence/controller-observation/before.json',
    'judgments/trial/evidence/controller-observation/after.json',
  ]);
  const withoutRequirement = mtestScenarioSchema.parse({
    ...scenario,
    requirements: [scenario.requirements?.[0]],
  });
  expect(observationDocumentReferences(withoutRequirement, grade)).toStrictEqual([]);
  expect(observationDocumentReferences(scenario, null)).toStrictEqual([]);
});

test('a frozen observation finding cites nothing and therefore adds no document', () => {
  const frozen = gradeSchema.parse({
    ...grade,
    checks: {
      requirements: scenario.requirements,
      findings: [
        grade.checks.findings[0],
        {
          requirement_id: 'protected-fields',
          verdict: 'ungradable',
          observation: null,
          evidence: [],
          explanation: 'The controller observation is a post-release fact.',
        },
      ],
    },
  });
  expect(observationDocumentReferences(scenario, frozen)).toStrictEqual([]);
});
