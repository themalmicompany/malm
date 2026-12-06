import type { EvalRequirement, CheckFinding } from '@malm/eval-contracts';
import type { CallOrdering, GradingObservations } from '../../evidence/observations.schema.ts';
import { commandAttempts } from '../cli/check-command-result.ts';
import { toolAttempts } from '../mcp/check-tool-result.ts';

const relation = (before: CallOrdering[] = [], after: CallOrdering[] = []) => {
  const facts = before.flatMap((a) =>
    after
      .filter((b) => a.scope === b.scope && a.basis === b.basis)
      .map((b) => {
        if (a.completed !== null && a.completed < b.started) {
          return 'before';
        }
        if (
          (b.completed !== null && b.completed < a.started) ||
          (a.basis === 'clock' && a.completed !== null && a.completed > b.started)
        ) {
          return 'not-before';
        }
        return 'unknown';
      }),
  );
  if (facts.includes('before') && facts.includes('not-before')) {
    return 'unknown';
  }
  return facts.includes('before')
    ? 'before'
    : facts.includes('not-before')
      ? 'not-before'
      : 'unknown';
};

export const checkCallSequence = (
  requirement: Extract<EvalRequirement, { kind: 'sequence' }>,
  requirements: EvalRequirement[],
  observations: GradingObservations,
): CheckFinding => {
  const evidence: CheckFinding['evidence'] = [...observations.call_count_evidence];
  let uncertain =
    observations.call_coverage !== 'complete' ||
    observations.cli.some(
      (call) => call.execution.status === 'unknown' || call.command.includes(null),
    );
  const steps = requirement.steps.map((id) => {
    const target = requirements.find((entry) => entry.id === id);
    if (!target || (target.kind !== 'cli' && target.kind !== 'mcp' && target.kind !== 'tool')) {
      throw new Error('Invalid call sequence reference.');
    }
    const evaluated =
      target.kind === 'cli'
        ? commandAttempts(target, requirements, observations)
        : toolAttempts(target, requirements, observations);
    if ('selected' in evaluated && evaluated.selected.limitation) {
      uncertain = true;
      evidence.push(...evaluated.selected.evidence);
    }
    if (target.kind === 'tool' && observations.native_tools === undefined) {
      uncertain = true;
    }
    return evaluated.calls.flatMap((call, index) => {
      const attempt = evaluated.attempts[index];
      evidence.push(
        ...call.evidence,
        ...(call.ordering ?? []).flatMap((position) => position.evidence),
        ...(attempt?.evidence ?? []),
      );
      const success =
        'success' in call ? call.success : call.exit_code === null ? null : call.exit_code === 0;
      if (!attempt || attempt.verdict === 'fail' || success === false) {
        return [];
      }
      return [
        {
          reference: { requirement_id: id, kind: target.kind, call_id: call.id },
          ordering: call.ordering,
          passed: attempt.verdict === 'pass' && success === true,
        },
      ];
    });
  });
  // Keep one reachable prefix per attempt. No retry-combination enumeration.
  const chain = (allowUnknown: boolean) => {
    let reachable = (steps[0] ?? [])
      .filter((call) => allowUnknown || call.passed)
      .map((call) => [call]);
    let longest = reachable[0] ?? [];
    for (const step of steps.slice(1)) {
      reachable = step
        .filter((call) => allowUnknown || call.passed)
        .flatMap((call) => {
          const prefix = reachable.find((previous) => {
            const last = previous.at(-1);
            if (
              !last ||
              (!allowUnknown &&
                previous.some(
                  (entry) =>
                    entry.reference.kind === call.reference.kind &&
                    entry.reference.call_id === call.reference.call_id,
                ))
            ) {
              return false;
            }
            const order = relation(last.ordering, call.ordering);
            return order === 'before' || (allowUnknown && order === 'unknown');
          });
          return prefix ? [[...prefix, call]] : [];
        });
      longest = reachable[0] ?? longest;
    }
    return { complete: reachable.length > 0, calls: longest };
  };
  const proven = chain(false);
  const possible = proven.complete ? proven : chain(true);
  const verdict = proven.complete ? 'pass' : uncertain || possible.complete ? 'ungradable' : 'fail';
  return {
    requirement_id: requirement.id,
    verdict,
    observation: {
      steps: requirement.steps,
      matched_calls: proven.calls.map((call) => call.reference),
      blocked_step: proven.complete ? null : (requirement.steps[proven.calls.length] ?? null),
    },
    explanation: proven.complete
      ? `Successful calls satisfy ${requirement.steps.join(' → ')}; each finishes before the next starts. Intervening calls and retries are allowed.`
      : verdict === 'fail'
        ? `No successful chain satisfies ${requirement.steps.join(' → ')} in the complete retained evidence. Step ${requirement.steps[proven.calls.length] ?? 'unknown'} could not follow the proven prefix; it is missing, failed, or ran out of order.`
        : `Cannot establish ${requirement.steps.join(' → ')}. Call results or ordering evidence are missing, ambiguous, overlapping in a trace batch, or belong to different sources.`,
    evidence: evidence.filter(
      (reference, index) =>
        evidence.findIndex(
          (entry) =>
            entry.path === reference.path &&
            entry.pointer === reference.pointer &&
            entry.line === reference.line,
        ) === index,
    ),
  };
};
