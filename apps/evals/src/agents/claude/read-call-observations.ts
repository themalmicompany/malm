import { isMcpInterface, type EvalInterface } from '@malm/eval-contracts';
import { claudeToolResultSchema } from './tool-result.schema.ts';
import { readNativeToolResults } from './read-native-tool-results.ts';
import {
  claudeShellArgumentsSchema,
  claudeShellResultSchema,
  claudeTextContentSchema,
} from './call-observation.schema.ts';
import {
  emptyCallObservations,
  parseRecordedOutput,
  type TaskTrajectory,
} from '../shared/call-observation-helpers.ts';

export const readClaudeCallObservations = async (
  directory: string,
  target: EvalInterface,
  source: TaskTrajectory,
) => {
  const observations = emptyCallObservations();
  const nativeResults =
    target.kind !== 'cli' ? await readNativeToolResults(directory, source.path) : [];
  const responses = source.data.steps.flatMap((step) =>
    (step.observation?.results ?? []).map((result, index) => ({
      ...result,
      reference: {
        path: source.path,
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
      const parsed = claudeToolResultSchema.safeParse(response?.extra);
      const metadata = parsed.success ? parsed.data : undefined;
      const parsedShell = claudeShellResultSchema.safeParse(
        metadata?.tool_result_metadata?.tool_use_result,
      );
      const native = parsedShell.success ? parsedShell.data : undefined;
      const raw = metadata?.tool_result_metadata?.raw_tool_result;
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
        ],
      };
      if (call.function_name === 'Bash') {
        const args = claudeShellArgumentsSchema.safeParse(call.arguments);
        const isError = raw?.is_error ?? metadata?.tool_result_is_error;
        const failureCode =
          typeof raw?.content === 'string' ? /^Exit code: (\d+)\n/u.exec(raw.content) : null;
        observations.shell.push({
          ...common,
          command: args.success && !conflicting ? args.data.command : null,
          state:
            conflicting || matches.length > 1
              ? 'conflicting'
              : native?.interrupted
                ? 'incomplete'
                : response
                  ? 'completed'
                  : 'unknown',
          interpretation: 'pending',
          limitations:
            conflicting || matches.length > 1
              ? ['Conflicting Claude call/result records; no result was selected.']
              : !native
                ? ['Structured shell output is unavailable in the Claude result.']
                : [],
          ...parseRecordedOutput(native?.interrupted ? undefined : native?.stdout),
          exit_code:
            native?.exitCode ??
            native?.exit_code ??
            (native?.interrupted
              ? null
              : failureCode
                ? Number(failureCode[1])
                : isError === false
                  ? 0
                  : null),
        });
      }
      const pluginMcp =
        target.kind === 'plugin' ? /^mcp__(.+?)__(.+)$/u.exec(call.function_name) : null;
      if (
        (isMcpInterface(target) && call.function_name.startsWith(`mcp__${target.server_name}__`)) ||
        pluginMcp
      ) {
        const nativeMatches = nativeResults.filter(
          (result) => result.block.tool_use_id === call.tool_call_id,
        );
        const nativeResult =
          !conflicting && nativeMatches.length === 1 ? nativeMatches[0] : undefined;
        const resultBlock =
          conflicting || nativeMatches.length > 1 ? undefined : (nativeResult?.block ?? raw);
        const content = claudeTextContentSchema.safeParse(resultBlock?.content);
        const text = content.success
          ? typeof content.data === 'string'
            ? content.data
            : content.data.map((entry) => entry.text).join('\n\n')
          : undefined;
        observations.mcp.push({
          ...common,
          server: isMcpInterface(target) ? target.server_name : (pluginMcp?.[1] ?? ''),
          evidence: [...common.evidence, ...(nativeResult ? [nativeResult.reference] : [])],
          tool: isMcpInterface(target)
            ? call.function_name.slice(`mcp__${target.server_name}__`.length)
            : (pluginMcp?.[2] ?? ''),
          success:
            nativeMatches.length > 1
              ? null
              : resultBlock
                ? // In a native Claude tool_result, omitted is_error means a normal result.
                  !(resultBlock.is_error ?? false)
                : response && metadata?.tool_result_is_error !== undefined
                  ? !metadata.tool_result_is_error
                  : null,
          ...parseRecordedOutput(text),
        });
      }
    }
  }
  if (target.kind === 'plugin') {
    observations.call_coverage = allCalls.every(
      (call) =>
        responses.filter((response) => response.source_call_id === call.tool_call_id).length === 1,
    )
      ? 'complete'
      : 'partial';
  }
  return observations;
};
