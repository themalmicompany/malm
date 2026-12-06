import type { EvalRequirement } from '@malm/eval-contracts';
import type { GradingObservations } from '../../evidence/observations.schema.ts';
import { selectCallObservation } from '../shared/select-call-observation.ts';
import { createCheckFinding, type Comparison } from '../shared/create-check-finding.ts';
import { compareJsonFields } from '../shared/compare-json-fields.ts';

export const checkToolResult = (
  requirement: Extract<EvalRequirement, { kind: 'mcp' | 'tool' }>,
  requirements: EvalRequirement[],
  observations: GradingObservations,
) => {
  if (requirement.kind === 'tool' && observations.native_tools === undefined) {
    return createCheckFinding(requirement.id, null, [
      {
        verdict: 'ungradable',
        explanation: 'Native custom-tool evidence is not available for this agent.',
        evidence: [],
      },
    ]);
  }
  const { selected, attempts } = toolAttempts(requirement, requirements, observations);
  if (selected.limitation) {
    return createCheckFinding(requirement.id, null, [
      {
        verdict: 'ungradable',
        explanation: selected.limitation,
        evidence: selected.evidence,
      },
    ]);
  }
  const passed = attempts.some((attempt) => attempt.verdict === 'pass');
  const complete = observations.call_coverage === 'complete';
  const verdict = passed
    ? 'pass'
    : complete && attempts.every((attempt) => attempt.verdict === 'fail')
      ? 'fail'
      : 'ungradable';
  return createCheckFinding(
    requirement.id,
    {
      attempts: attempts.map((attempt) => ({
        verdict: attempt.verdict,
        observation: attempt.observation,
        explanation: attempt.explanation,
      })),
      observed_calls: attempts.length
        ? []
        : (requirement.kind === 'tool' ? (observations.native_tools ?? []) : observations.mcp).map(
            (call) => ({
              call_id: call.id,
              tool: call.tool,
              arguments: call.arguments,
            }),
          ),
    },
    [
      {
        verdict,
        explanation: passed
          ? `At least one of ${String(attempts.length)} matching calls satisfies every expectation. All attempts still count toward the call budget.`
          : verdict === 'ungradable'
            ? 'No confirmed passing call; missing or ambiguous evidence could change this result.'
            : attempts.length
              ? 'Every matching call failed at least one expectation.'
              : 'No call in the complete retained evidence matched the required tool and arguments.',
        evidence: [
          ...selected.evidence,
          ...attempts.flatMap((attempt) => attempt.evidence),
          ...(!attempts.length ? observations.call_count_evidence : []),
        ],
      },
    ],
  );
};

export const toolAttempts = (
  requirement: Extract<EvalRequirement, { kind: 'mcp' | 'tool' }>,
  requirements: EvalRequirement[],
  observations: GradingObservations,
) => {
  const selected = selectCallObservation(requirement, observations, requirements);
  const attempts = selected.calls
    .filter((call) => 'success' in call)
    .map((call) => {
      const comparisons: Comparison[] = compareJsonFields(
        requirement,
        requirements,
        observations,
        call,
      );
      if (requirement.expect.success !== undefined) {
        comparisons.push({
          verdict:
            call.success === null
              ? 'ungradable'
              : call.success === requirement.expect.success
                ? 'pass'
                : 'fail',
          explanation:
            call.success === null
              ? 'Tool success/error status was not captured.'
              : `Expected tool success ${String(requirement.expect.success)}; recorded ${String(call.success)}.`,
          evidence: call.evidence,
        });
      }
      if (requirement.expect.output_contains) {
        const textOutput = call.text_output;
        const available = call.output_complete && textOutput !== undefined && textOutput !== null;
        comparisons.push({
          verdict: !available
            ? 'ungradable'
            : requirement.expect.output_contains.every((text) => textOutput.includes(text))
              ? 'pass'
              : 'fail',
          explanation: available
            ? `Expected text output to contain ${requirement.expect.output_contains.map((text) => JSON.stringify(text)).join(', ')}.`
            : 'Complete tool text output was not retained.',
          evidence: call.evidence,
        });
      }
      return createCheckFinding(
        requirement.id,
        {
          call_id: call.id,
          ...('server' in call ? { server: call.server } : {}),
          tool: call.tool,
          arguments: call.arguments,
          success: call.success,
          output: call.output,
        },
        comparisons,
      );
    });
  return { selected, calls: selected.calls.filter((call) => 'success' in call), attempts };
};
