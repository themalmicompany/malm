import type { CheckFinding, EvalRequirement } from '@malm/eval-contracts';
import type {
  GradingObservations,
  CliObservation,
  McpObservation,
  NativeToolObservation,
} from '../../evidence/observations.schema.ts';
import { matchCommand } from '../cli/match-command.ts';
import { matchToolArguments } from '../mcp/match-tool-call.ts';
import { readJsonField } from './read-json-field.ts';
import type {
  ResolvedField,
  ResponseRequirement,
  ValueMatcherShape,
} from './types/grading-types.schema.ts';

/** References require one call, not whichever response happens to pass. Schema validation prevents cycles. */
export const resolveExpectedField = (
  expectation: ValueMatcherShape,
  requirements: EvalRequirement[],
  observations: GradingObservations,
): ResolvedField => {
  if (expectation.kind === 'equals') {
    return { status: 'known', value: expectation.value, evidence: [] };
  }
  const target = requirements.find((entry) => entry.id === expectation.requirement_id);
  const selected =
    target?.kind === 'cli' || target?.kind === 'mcp' || target?.kind === 'tool'
      ? selectCallObservation(target, observations, requirements)
      : undefined;
  const call = selected?.call;
  if (!call) {
    return {
      status: 'unknown',
      reason: `Reference ${expectation.requirement_id} needs one unambiguous call.`,
      evidence: selected?.calls.flatMap((entry) => entry.evidence) ?? [],
    };
  }
  if (expectation.from === 'output' && (!call.output_complete || call.json_valid !== true)) {
    return {
      status: 'unknown',
      reason: `Reference ${expectation.requirement_id} needs complete JSON output.`,
      evidence: call.evidence,
    };
  }
  const value = readJsonField(call[expectation.from], expectation.from_path);
  if (value === undefined) {
    return {
      status: 'unknown',
      reason: `Reference ${expectation.requirement_id} has no ${expectation.from} field ${JSON.stringify(expectation.from_path)}.`,
      evidence: call.evidence,
    };
  }
  return { status: 'known', value, evidence: call.evidence };
};

/** Return all attempts for grading; expose a single call only for unambiguous data references. */
export const selectCallObservation = (
  requirement: ResponseRequirement,
  observations: GradingObservations,
  requirements: EvalRequirement[] = [],
): {
  calls: Array<CliObservation | McpObservation | NativeToolObservation>;
  call: CliObservation | McpObservation | NativeToolObservation | undefined;
  limitation?: string;
  evidence: CheckFinding['evidence'];
} => {
  if (requirement.kind === 'cli') {
    const calls = observations.cli.filter((call) => matchCommand(call.command, requirement.match));
    return { calls, call: calls.length === 1 ? calls[0] : undefined, evidence: [] };
  }
  const fields: Array<{ path: string[]; value: CheckFinding['observation'] }> = [];
  const evidence: CheckFinding['evidence'] = [];
  for (const expectation of requirement.match.arguments ?? []) {
    const resolved = resolveExpectedField(expectation, requirements, observations);
    evidence.push(...resolved.evidence);
    if (resolved.status === 'unknown') {
      return { calls: [], call: undefined, limitation: resolved.reason, evidence };
    }
    fields.push({ path: expectation.path, value: resolved.value });
  }
  const calls = (
    requirement.kind === 'tool' ? (observations.native_tools ?? []) : observations.mcp
  ).filter(
    (call) =>
      (Array.isArray(requirement.match.tool)
        ? requirement.match.tool.includes(call.tool)
        : call.tool === requirement.match.tool) &&
      (requirement.kind !== 'mcp' ||
        !requirement.match.server ||
        ('server' in call && call.server === requirement.match.server)) &&
      matchToolArguments(call, fields),
  );
  return { calls, call: calls.length === 1 ? calls[0] : undefined, evidence };
};
