import { v4 as randomUUID } from 'uuid';
import {
  gradeSchema,
  MTEST_OBSERVATION_PLACEHOLDER_EXPLANATION,
  type CheckFinding,
  type EvalRequirement,
  type EvalScenario,
} from '@malm/eval-contracts';
import type { GradingObservations } from '../evidence/observations.schema.ts';
import { checkCommandResult } from './cli/check-command-result.ts';
import { checkToolResult } from './mcp/check-tool-result.ts';
import { checkOutputFile } from './shared/check-output-file.ts';
import { checkCallSequence } from './sequence/check-call-sequence.ts';
import { checkInterfaceCallCount } from './shared/check-interface-call-count.ts';
import { scenarioResult } from './shared/scenario-result.ts';

const gradeRequirement = (
  requirement: EvalRequirement,
  scenario: EvalScenario,
  observations: GradingObservations,
): CheckFinding => {
  try {
    switch (requirement.kind) {
      case 'cli':
        return checkCommandResult(requirement, scenario.requirements ?? [], observations);
      case 'mcp':
      case 'tool':
        return checkToolResult(requirement, scenario.requirements ?? [], observations);
      case 'file':
        return checkOutputFile(requirement, observations);
      case 'sequence':
        return checkCallSequence(requirement, scenario.requirements ?? [], observations);
      case 'call-limit':
        return checkInterfaceCallCount(requirement, observations);
      case 'linear-observation':
        return {
          requirement_id: requirement.id,
          verdict: 'ungradable',
          observation: null,
          evidence: [],
          explanation: MTEST_OBSERVATION_PLACEHOLDER_EXPLANATION,
        };
    }
  } catch {
    return {
      requirement_id: requirement.id,
      verdict: 'error',
      observation: null,
      evidence: [],
      explanation:
        'The grader could not evaluate this requirement. This is not a candidate failure.',
      error: {
        code: 'REQUIREMENT_GRADING_FAILED',
        message: `Grading failed for requirement ${requirement.id}.`,
        hint: 'Preserve the run evidence and retry offline grading after fixing the grader. No new agent run is needed.',
      },
    };
  }
};

/** Assemble a new grading revision without Docker, credentials, source parsing or persistence. */
export const gradeTrial = (
  runId: string,
  trialId: string,
  scenario: EvalScenario,
  observations: GradingObservations,
) => {
  const grade = gradeSchema.parse({
    grade_id: randomUUID(),
    execution_id: runId,
    trial_id: trialId,
    created_at: new Date().toISOString(),
    grader: { name: 'configured-interface-checks', version: '2.1.0' },
    grading_policy: 'independent-v1',
    reviews: [],
    checks: {
      requirements: scenario.requirements ?? [],
      findings: (scenario.requirements ?? []).map((requirement) =>
        gradeRequirement(requirement, scenario, observations),
      ),
    },
    limitations: observations.limitations,
  });
  return {
    grade,
    result: scenarioResult(grade.checks, grade.reviews),
  };
};
