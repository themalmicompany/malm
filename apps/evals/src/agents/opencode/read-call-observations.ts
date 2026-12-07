import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseJson } from '@malm/contracts';
import { isMcpInterface, type EvalInterface } from '@malm/eval-contracts';
import { readArtifact } from '../../evidence/utils/read-evidence-file.ts';
import { openCodeToolEventSchema } from './tool-event.schema.ts';
import { openCodeEnvelopeSchema, openCodeShellArgumentsSchema } from './call-observation.schema.ts';
import {
  emptyCallObservations,
  parseRecordedOutput,
  type TaskTrajectory,
} from '../shared/call-observation-helpers.ts';

/** Anchor every task call to Harbor, then supplement it with native results when available. */
export const readOpenCodeCallObservations = async (
  directory: string,
  target: EvalInterface,
  source: TaskTrajectory,
  pluginServers: string[] = [],
) => {
  const observations = emptyCallObservations();
  const path = join(dirname(source.path), 'opencode.txt');
  const native = await readArtifact(directory, path);
  const events = new Map<
    string,
    Array<{ event: ReturnType<typeof openCodeToolEventSchema.parse>; line: number }>
  >();
  if (native.status !== 'available') {
    observations.limitations.push(
      `OpenCode tool stream is ${native.reason}. Task submissions remain available from the runtime.`,
    );
  } else {
    for (const [index, line] of native.data.toString('utf8').split('\n').entries()) {
      if (!line.trim()) {
        continue;
      }
      let value;
      try {
        value = parseJson(line);
      } catch {
        observations.limitations.push(`${path}:${String(index + 1)} is not a complete JSON event.`);
        continue;
      }
      const envelope = openCodeEnvelopeSchema.safeParse(value);
      if (!envelope.success || envelope.data.type !== 'tool_use') {
        continue;
      }
      const parsed = openCodeToolEventSchema.safeParse(value);
      if (!parsed.success) {
        observations.limitations.push(
          `${path}:${String(index + 1)} contains an unsupported OpenCode tool event; no result was inferred.`,
        );
        continue;
      }
      if (!['completed', 'error'].includes(parsed.data.part.state.status)) {
        continue;
      }
      const matches = events.get(parsed.data.part.callID) ?? [];
      matches.push({ event: parsed.data, line: index + 1 });
      events.set(parsed.data.part.callID, matches);
    }
  }
  const calls = source.data.steps.flatMap((step) =>
    (step.tool_calls ?? []).map((call) => ({ step, call })),
  );
  const seen = new Set<string>();
  for (const { step, call } of calls) {
    if (seen.has(call.tool_call_id)) {
      continue;
    }
    seen.add(call.tool_call_id);
    const matches = events.get(call.tool_call_id) ?? [];
    const conflicting =
      matches.length > 1 ||
      matches.some(
        ({ event }) =>
          event.part.tool !== call.function_name ||
          !isDeepStrictEqual(event.part.state.input, call.arguments),
      ) ||
      calls.filter((entry) => entry.call.tool_call_id === call.tool_call_id).length > 1;
    const event = !conflicting && matches.length === 1 ? matches[0]?.event : undefined;
    const common = {
      id: call.tool_call_id,
      arguments: call.arguments,
      ...(step.timestamp ? { timestamp: step.timestamp } : {}),
      evidence: [
        ...calls
          .filter((entry) => entry.call.tool_call_id === call.tool_call_id)
          .map((entry) => entry.step.reference),
        ...matches.map(({ line }) => ({ path, line })),
      ],
    };
    const output = parseRecordedOutput(
      event?.part.state.metadata?.truncated ? undefined : event?.part.state.output,
    );
    if (call.function_name === 'bash') {
      const args = openCodeShellArgumentsSchema.safeParse(call.arguments);
      observations.shell.push({
        ...common,
        ...output,
        command: args.success && !conflicting ? args.data.command : null,
        state: conflicting ? 'conflicting' : event ? 'completed' : 'unknown',
        exit_code: event?.part.state.metadata?.exit ?? null,
        interpretation: 'pending',
        limitations: conflicting
          ? ['Conflicting tool-call records; individual results were not selected.']
          : event
            ? []
            : ['No supported terminal native result was found for this task call.'],
      });
    }
    const server = isMcpInterface(target)
      ? target.server_name
      : target.kind === 'plugin'
        ? [...pluginServers]
            .sort((a, b) => b.length - a.length)
            .find((name) => call.function_name.startsWith(`${name}_`))
        : undefined;
    if (server && call.function_name.startsWith(`${server}_`)) {
      observations.mcp.push({
        ...common,
        ...output,
        server,
        tool: call.function_name.slice(server.length + 1),
        // OpenCode 1.18.30 mcp/catalog.ts throws on MCP isError; its completed
        // event therefore means a normal tool result, not verified business success.
        success: event ? event.part.state.status === 'completed' : null,
      });
    }
    if (
      target.kind === 'plugin' &&
      !server &&
      ![
        'bash',
        'read',
        'write',
        'edit',
        'patch',
        'apply_patch',
        'glob',
        'grep',
        'list',
        'webfetch',
        'websearch',
        'codesearch',
        'task',
        'skill',
        'question',
        'todowrite',
        'todoread',
        'plan_enter',
        'plan_exit',
      ].includes(call.function_name)
    ) {
      observations.native_tools ??= [];
      observations.native_tools.push({
        ...common,
        ...output,
        tool: call.function_name,
        success: event ? event.part.state.status === 'completed' : null,
      });
    }
    if (conflicting) {
      observations.limitations.push(
        `Tool call ${call.tool_call_id} has conflicting records; other calls remain usable.`,
      );
    }
  }
  for (const id of events.keys()) {
    if (!seen.has(id)) {
      observations.limitations.push(
        `Native tool call ${id} could not be associated with the task trajectory and was excluded from task grading (${path}).`,
      );
    }
  }
  if (target.kind === 'plugin') {
    observations.native_tools ??= [];
    observations.call_coverage =
      native.status === 'available' && observations.limitations.length === 1
        ? 'complete'
        : 'partial';
  }
  return observations;
};
