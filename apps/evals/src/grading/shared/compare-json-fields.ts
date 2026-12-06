import { isDeepStrictEqual } from 'node:util';
import type { EvalRequirement } from '@malm/eval-contracts';
import type { GradingObservations } from '../../evidence/observations.schema.ts';
import { selectCallObservation, resolveExpectedField } from './select-call-observation.ts';
import { readJsonField } from './read-json-field.ts';
import type { Comparison, ResponseRequirement } from './types/grading-types.schema.ts';

export const compareJsonFields = (
  requirement: ResponseRequirement,
  requirements: EvalRequirement[],
  observations: GradingObservations,
  call = selectCallObservation(requirement, observations, requirements).call,
): Comparison[] => {
  return (requirement.expect.output ?? []).map((expectation) => {
    const fieldName = JSON.stringify(expectation.path);
    const evidence = [...(call?.evidence ?? [])];
    if (!call?.output_complete) {
      return {
        verdict: 'ungradable',
        explanation: `JSON field ${fieldName} cannot be checked because the response is incomplete.`,
        evidence,
      };
    }
    if (call.json_valid === false) {
      return {
        verdict: 'fail',
        explanation: `Expected JSON field ${fieldName}, but the complete output is not valid JSON.`,
        evidence,
      };
    }
    const resolved = resolveExpectedField(expectation, requirements, observations);
    evidence.push(...resolved.evidence);
    if (resolved.status === 'unknown') {
      return { verdict: 'ungradable', explanation: resolved.reason, evidence };
    }
    const actual = readJsonField(call.output, expectation.path);
    const passed = actual !== undefined && isDeepStrictEqual(actual, resolved.value);
    return {
      verdict: passed ? 'pass' : 'fail',
      explanation: `JSON field ${fieldName} ${passed ? 'matches' : 'does not match'} the configured expectation.`,
      evidence,
    };
  });
};
