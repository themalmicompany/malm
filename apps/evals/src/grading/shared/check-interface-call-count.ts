import type { CheckFinding } from '@malm/eval-contracts';
import type { GradingObservations } from '../../evidence/observations.schema.ts';

import type { CallCountRequirement } from './types/grading-types.schema.ts';

const uniqueEvidence = (observations: GradingObservations): CheckFinding['evidence'] =>
  [
    ...observations.call_count_evidence,
    ...[
      ...observations.cli,
      ...observations.mcp,
      ...(observations.native_tools ?? []),
      ...observations.shell,
    ].flatMap((observation) => observation.evidence),
  ].filter(
    (reference, index, references) =>
      references.findIndex(
        (candidate) =>
          candidate.path === reference.path &&
          candidate.pointer === reference.pointer &&
          candidate.line === reference.line,
      ) === index,
  );

/** Grade the configured upper bound from confirmed task-phase interface calls. */
export const checkInterfaceCallCount = (
  requirement: CallCountRequirement,
  observations: GradingObservations,
): CheckFinding => {
  const confirmedCalls =
    observations.cli.filter(
      (call) => call.source === 'recorder' || call.execution.status === 'known',
    ).length +
    observations.mcp.length +
    (observations.native_tools?.length ?? 0);
  const maxCalls = requirement.max_calls;
  const exceedsBudget = confirmedCalls > maxCalls;
  const complete = observations.call_coverage === 'complete';
  const verdict = exceedsBudget ? 'fail' : complete ? 'pass' : 'ungradable';
  const evidence = uniqueEvidence(observations);
  const coverage = observations.call_coverage;
  const explanation = exceedsBudget
    ? `${String(confirmedCalls)} confirmed interface calls exceed the configured maximum of ${String(maxCalls)}.`
    : complete
      ? `${String(confirmedCalls)} confirmed interface calls are within the configured maximum of ${String(maxCalls)}.`
      : `${String(confirmedCalls)} interface calls are confirmed, but ${coverage} call coverage cannot establish that the maximum of ${String(maxCalls)} was respected.`;
  return {
    requirement_id: requirement.id,
    verdict,
    observation: {
      confirmed_calls: confirmedCalls,
      max_calls: maxCalls,
      coverage,
    },
    explanation,
    evidence,
  };
};
