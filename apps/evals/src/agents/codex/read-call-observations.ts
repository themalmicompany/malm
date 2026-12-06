import { isMcpInterface, type EvalInterface } from '@malm/eval-contracts';
import { parseJson } from '@malm/contracts';
import type { GradingObservations } from '../../evidence/observations.schema.ts';
import type { readHarborTrajectory } from '../../evidence/harbor/read-harbor-evidence.ts';
import { dirname } from 'node:path';
import { trajectoryOrdering } from '../shared/read-call-ordering.ts';
import { readCodexToolEvents } from './read-native-tool-events.ts';
import {
  codexResponseTextSchema,
  codexShellArgumentsSchema,
} from './schemas/native-tool-event.schema.ts';
import { emptyCallObservations, parseRecordedOutput } from '../shared/call-observation-helpers.ts';

const parseOutput = (value: string) => {
  try {
    return { output: parseJson(value), json_valid: true };
  } catch {
    return { output: value, json_valid: false };
  }
};

/** Supplement task calls with native Codex results without counting the same calls twice. */
export const readCodexCallObservations = async (
  directory: string,
  path: string,
  target: EvalInterface,
  source: Extract<Awaited<ReturnType<typeof readHarborTrajectory>>, { status: 'available' }>,
): Promise<
  Pick<GradingObservations, 'shell' | 'cli' | 'mcp' | 'call_coverage' | 'limitations'>
> => {
  const observations = emptyCallObservations();
  const native = await readCodexToolEvents(
    directory,
    dirname(path),
    new Set(
      source.data.steps.flatMap((step) => (step.tool_calls ?? []).map((call) => call.tool_call_id)),
    ),
  );
  observations.limitations.push(...native.limitations);
  const responses = source.data.steps.flatMap((step) =>
    (step.observation?.results ?? []).map((result, index) => ({
      ...result,
      reference: {
        path,
        pointer: `${step.reference.pointer}/observation/results/${String(index)}`,
      },
    })),
  );
  const seen = new Set<string>();
  const allCalls = source.data.steps.flatMap((step) => step.tool_calls ?? []);
  for (const step of source.data.steps) {
    for (const call of step.tool_calls ?? []) {
      if (seen.has(call.tool_call_id)) {
        continue;
      }
      seen.add(call.tool_call_id);
      const conflicting =
        allCalls.filter((entry) => entry.tool_call_id === call.tool_call_id).length > 1;
      const matches = responses.filter((result) => result.source_call_id === call.tool_call_id);
      const response = !conflicting && matches.length === 1 ? matches[0] : undefined;
      const nativeMatches = [...native.events.values()].filter(
        (event) => event.item.id === call.tool_call_id,
      );
      const nativeEvent = !conflicting && nativeMatches.length === 1 ? nativeMatches[0] : undefined;
      const common = {
        id: call.tool_call_id,
        arguments: call.arguments,
        ...(step.timestamp ? { timestamp: step.timestamp } : {}),
        evidence: [
          ...source.data.steps
            .filter((entry) =>
              entry.tool_calls?.some((tool) => tool.tool_call_id === call.tool_call_id),
            )
            .map((entry) => entry.reference),
          ...matches.map((entry) => entry.reference),
          ...(nativeEvent ? [nativeEvent.reference] : []),
        ],
      };
      if (call.function_name === 'exec_command') {
        const args = codexShellArgumentsSchema.safeParse(call.arguments);
        const text = codexResponseTextSchema.safeParse(response?.content);
        const result = text.success
          ? /^Chunk ID: [^\n]+\nWall time: [^\n]+\nProcess exited with code (-?\d+)\nOriginal token count: \d+\nOutput:\n([\s\S]*)$/u.exec(
              text.data,
            )
          : null;
        const complete =
          result !== null &&
          !/tokens truncated|output truncated/iu.test(text.success ? text.data : '');
        const execution = nativeEvent?.item.type === 'CommandExecution' ? nativeEvent.item : null;
        const nativeComplete =
          execution !== null &&
          ['completed', 'failed'].includes(execution.status) &&
          !/tokens truncated|output truncated/iu.test(execution.stdout);
        observations.shell.push({
          ...common,
          command: args.success && !conflicting ? args.data.cmd : null,
          state: conflicting
            ? 'conflicting'
            : (execution && ['completed', 'failed'].includes(execution.status)) || result
              ? 'completed'
              : 'unknown',
          interpretation: 'pending',
          limitations: conflicting
            ? ['Conflicting Codex tool-call IDs; no result was selected.']
            : !execution && !result
              ? ['No supported terminal shell result was found.']
              : [],
          ...(nativeComplete
            ? parseOutput(execution.stdout)
            : complete
              ? parseOutput(result[2] ?? '')
              : { output: null, json_valid: null }),
          output_complete: nativeComplete || complete,
          exit_code: execution?.exit_code ?? (result ? Number(result[1]) : null),
        });
      }
    }
  }
  const position = trajectoryOrdering(source);
  const nativeIdCounts = new Map<string, number>();
  for (const event of native.events.values()) {
    nativeIdCounts.set(event.item.id, (nativeIdCounts.get(event.item.id) ?? 0) + 1);
  }
  if (target.kind !== 'cli') {
    // Native executions cover both direct calls and calls nested inside exec.
    // The native reader has already excluded turns outside the Harbor task.
    for (const [id, event] of native.events) {
      const item = event.item;
      if (
        item.type !== 'McpToolCall' ||
        (isMcpInterface(target) && item.server !== target.server_name)
      ) {
        continue;
      }
      const content = item.result;
      const text = content?.content.filter((entry) => entry.type === 'text') ?? [];
      const textOutput = parseRecordedOutput(
        content ? text.map((entry) => entry.text ?? '').join('\n\n') : undefined,
      );
      const ordering = nativeIdCounts.get(item.id) === 1 ? position(item.id) : undefined;
      observations.mcp.push({
        id,
        ...(ordering || event.ordering
          ? {
              ordering: [
                ...(ordering ? [ordering] : []),
                ...(event.ordering ? [event.ordering] : []),
              ],
            }
          : {}),
        arguments: item.arguments,
        timestamp: event.timestamp,
        evidence: [event.reference],
        ...textOutput,
        server: item.server,
        tool: item.tool,
        success: content && item.status === 'completed' ? !content.isError : null,
        ...(content?.structuredContent !== undefined
          ? { output: content.structuredContent, json_valid: true }
          : {}),
      });
    }
    const missing = allCalls.filter((call) => !native.anchoredCallIds.has(call.tool_call_id));
    if (missing.length) {
      observations.limitations.push(
        'Some Harbor task calls could not be anchored to native Codex history; MCP call coverage is incomplete.',
      );
    }
    observations.call_coverage =
      native.limitations.length === 0 && missing.length === 0 ? 'complete' : 'partial';
  }
  return observations;
};
