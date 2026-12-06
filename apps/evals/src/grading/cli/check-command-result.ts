import type { EvalRequirement } from '@malm/eval-contracts';
import type { GradingObservations } from '../../evidence/observations.schema.ts';
import { createCheckFinding, type Comparison } from '../shared/create-check-finding.ts';
import { compareJsonFields } from '../shared/compare-json-fields.ts';
import { compareCommandMatch } from './match-command.ts';

/** One invocation must satisfy every expectation, without mixing attempts. */
export const commandAttempts = (
  requirement: Extract<EvalRequirement, { kind: 'cli' }>,
  requirements: EvalRequirement[],
  observations: GradingObservations,
) => {
  const commandComparisons = observations.cli.map((call) => ({
    call,
    comparison: compareCommandMatch(call.command, requirement.match),
  }));
  const calls = commandComparisons
    .filter(({ comparison }) => comparison.matched)
    .map(({ call }) => call);
  const attempts = calls.map((call) => {
    const comparisons: Comparison[] = compareJsonFields(
      requirement,
      requirements,
      observations,
      call,
    );
    if (call.execution.status === 'unknown') {
      comparisons.push({
        verdict: 'ungradable',
        explanation: call.execution.reason,
        evidence: call.evidence,
      });
    }
    if (requirement.expect.exit_code !== undefined) {
      comparisons.push({
        verdict:
          call.exit_code === null
            ? 'ungradable'
            : call.exit_code === requirement.expect.exit_code
              ? 'pass'
              : 'fail',
        explanation:
          call.exit_code === null
            ? 'The CLI exit code cannot be attributed to this invocation.'
            : `Expected exit ${String(requirement.expect.exit_code)}; recorded ${String(call.exit_code)}.`,
        evidence: call.evidence,
      });
    }
    const expectedOutput = requirement.expect.output_contains;
    if (expectedOutput) {
      const textOutput = call.text_output;
      comparisons.push({
        verdict:
          !call.output_complete || textOutput === undefined || textOutput === null
            ? 'ungradable'
            : expectedOutput.every((text) => textOutput.includes(text))
              ? 'pass'
              : 'fail',
        explanation:
          !call.output_complete || textOutput === undefined || textOutput === null
            ? 'Complete CLI text output was not retained for this invocation.'
            : `Expected output to contain ${expectedOutput.map((text) => JSON.stringify(text)).join(', ')}.`,
        evidence: call.evidence,
      });
    }
    return createCheckFinding(
      requirement.id,
      {
        command: call.command,
        shell_call_id: call.shell_call_id,
        execution: call.execution,
        exit_code: call.exit_code,
        exit_attribution: call.exit_attribution,
        output: call.output,
        output_attribution: call.output_attribution,
      },
      comparisons,
    );
  });
  return { commandComparisons, calls, attempts };
};

export const checkCommandResult = (
  requirement: Extract<EvalRequirement, { kind: 'cli' }>,
  requirements: EvalRequirement[],
  observations: GradingObservations,
) => {
  const { commandComparisons, attempts } = commandAttempts(requirement, requirements, observations);
  const successfulAttempt = attempts.findIndex((attempt) => attempt.verdict === 'pass');
  const complete =
    observations.call_coverage === 'complete' &&
    !observations.cli.some(
      (call) => call.execution.status === 'unknown' || call.command.includes(null),
    ) &&
    (observations.cli.every((call) => call.source === 'recorder') ||
      !observations.shell.some((shell) =>
        ['unsupported', 'invalid'].includes(shell.interpretation),
      ));
  const verdict =
    successfulAttempt >= 0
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
      observed_commands:
        attempts.length === 0
          ? commandComparisons.map(({ call, comparison }) => ({
              command: call.command,
              closest_alternative: comparison.alternative + 1,
              differences: comparison.differences,
            }))
          : [],
    },
    [
      {
        verdict,
        explanation:
          successfulAttempt >= 0
            ? `Matching attempt ${String(successfulAttempt + 1)} of ${String(attempts.length)} satisfies every expectation. Other attempts remain visible and count toward effort.`
            : attempts.length === 0
              ? complete
                ? 'No invocation in the complete retained call evidence matched the configured requirement. This grades the requirement, not the overall task outcome.'
                : 'No matching invocation was recorded, but call evidence is incomplete. Missing evidence could change this result.'
              : verdict === 'fail'
                ? 'Every matching invocation in the complete retained call evidence failed at least one expectation.'
                : 'No confirmed successful invocation; incomplete or ambiguous evidence prevents a definitive failure.',
        evidence: [
          ...attempts.flatMap((attempt) => attempt.evidence),
          ...(attempts.length === 0 ? commandComparisons.flatMap(({ call }) => call.evidence) : []),
          ...(attempts.length === 0 ? observations.call_count_evidence : []),
          ...(verdict === 'ungradable' || attempts.length === 0
            ? observations.shell.flatMap((shell) => shell.evidence)
            : []),
        ],
      },
    ],
  );
};
