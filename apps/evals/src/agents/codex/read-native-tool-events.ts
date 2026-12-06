import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import type { CallOrdering } from '../../evidence/observations.schema.ts';
import { isDeepStrictEqual } from 'node:util';
import { readArtifact, resolveEvidencePath } from '../../evidence/utils/read-evidence-file.ts';
import {
  codexSessionRecordSchema,
  codexToolEventSchema,
  codexToolTimingSchema,
  type CodexToolEvent,
} from './schemas/native-tool-event.schema.ts';

/** Anchor native turns to Harbor task calls; nested executions have their own IDs. */
export const readCodexToolEvents = async (
  directory: string,
  agentPath: string,
  taskCallIds: Set<string>,
) => {
  const events = new Map<
    string,
    {
      item: CodexToolEvent['payload']['item'];
      ordering?: CallOrdering;
      timestamp: string;
      reference: { path: string; line: number };
    }
  >();
  const limitations: string[] = [];
  const anchoredCallIds = new Set<string>();
  let files: string[];
  try {
    const root = await resolveEvidencePath(directory, join(agentPath, 'sessions'));
    files = (await readdir(root, { recursive: true })).filter((file) => file.endsWith('.jsonl'));
  } catch {
    return {
      events,
      anchoredCallIds,
      limitations: [
        'Native Codex sessions are missing or inaccessible; detailed tool results are unavailable.',
      ],
    };
  }
  const conflictingIds = new Set<string>();
  for (const file of files) {
    const path = join(agentPath, 'sessions', file);
    const source = await readArtifact(directory, path);
    if (source.status !== 'available') {
      limitations.push(`Native session ${path} is ${source.reason}.`);
      continue;
    }
    const lines = source.data.toString('utf8').split('\n');
    const records: Array<{
      value: ReturnType<typeof parseJson>;
      line: number;
      session: string;
      turn?: string;
    }> = [];
    const taskTurns = new Set<string>();
    const invocations = new Map<string, number[]>();
    let session = path;
    let turn: string | undefined;
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) {
        continue;
      }
      let value;
      try {
        value = parseJson(line);
      } catch {
        limitations.push(
          `Native session ${path} has an incomplete or invalid record at line ${String(index + 1)}.`,
        );
        continue;
      }
      const record = codexSessionRecordSchema.safeParse(value);
      if (record.success) {
        const { type, payload } = record.data;
        if (type === 'session_meta' && payload.id) {
          session = payload.id;
        }
        if (type === 'turn_context' || (type === 'event_msg' && payload.type === 'task_started')) {
          turn = payload.turn_id;
        }
        if (
          type === 'response_item' &&
          ['function_call', 'custom_tool_call'].includes(payload.type ?? '') &&
          payload.call_id
        ) {
          const key = `${session}:${payload.call_id}`;
          invocations.set(key, [...(invocations.get(key) ?? []), index + 1]);
        }
        if (
          type === 'response_item' &&
          ['function_call', 'custom_tool_call'].includes(payload.type ?? '') &&
          payload.call_id &&
          taskCallIds.has(payload.call_id)
        ) {
          anchoredCallIds.add(payload.call_id);
          if (turn) {
            taskTurns.add(`${session}:${turn}`);
          }
        }
        records.push({ value, line: index + 1, session, ...(turn ? { turn } : {}) });
        if (
          type === 'event_msg' &&
          ['task_complete', 'turn_aborted'].includes(payload.type ?? '')
        ) {
          turn = undefined;
        }
      }
    }
    for (const record of records) {
      const parsed = codexToolEventSchema.safeParse(record.value);
      if (!parsed.success) {
        const envelope = codexSessionRecordSchema.parse(record.value);
        const item = envelope.payload.item;
        if (
          item &&
          ['McpToolCall', 'CommandExecution'].includes(item.type) &&
          (taskCallIds.has(item.id) ||
            (record.turn && taskTurns.has(`${record.session}:${record.turn}`)))
        ) {
          limitations.push(
            `Native task result ${item.id} has an unsupported format at ${path}:${String(record.line)}; no native result was inferred.`,
          );
        }
        continue;
      }
      const { item, thread_id, turn_id } = parsed.data.payload;
      const eventSession = thread_id ?? record.session;
      const eventTurn = turn_id ?? record.turn;
      if (
        !taskCallIds.has(item.id) &&
        !(eventTurn && taskTurns.has(`${eventSession}:${eventTurn}`))
      ) {
        if (!eventTurn) {
          limitations.push(
            `Native execution ${item.id} could not be assigned to a task turn (${path}:${String(record.line)}).`,
          );
        }
        continue;
      }
      const key = `${eventSession}:${item.id}`;
      const previous = events.get(key);
      if (previous) {
        if (!isDeepStrictEqual(previous.item, item)) {
          conflictingIds.add(key);
        }
        continue;
      }
      const starts = invocations.get(key);
      const started = starts?.length === 1 ? starts[0] : undefined;
      const timing = codexToolTimingSchema.safeParse(record.value);
      const ordering: CallOrdering | undefined =
        timing.success && ['completed', 'failed'].includes(item.status)
          ? {
              scope: path,
              basis: 'clock',
              started: timing.data.payload.started_at_ms,
              completed: timing.data.payload.completed_at_ms,
              evidence: [{ path, line: record.line }],
            }
          : started !== undefined &&
              started < record.line &&
              ['completed', 'failed'].includes(item.status)
            ? {
                scope: path,
                basis: 'trace',
                started,
                completed: record.line,
                evidence: [
                  { path, line: started },
                  { path, line: record.line },
                ],
              }
            : undefined;
      events.set(key, {
        item,
        ...(ordering ? { ordering } : {}),
        timestamp: parsed.data.timestamp,
        reference: { path, line: record.line },
      });
    }
  }
  for (const id of conflictingIds) {
    events.delete(id);
    limitations.push(`Native tool result ${id} has conflicting records; it was not used.`);
  }
  return { events, limitations, anchoredCallIds };
};
