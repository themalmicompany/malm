import { expect, test } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalScenarioSchema } from '@malm/eval-contracts';
import { gradeTrial } from '../grade-trial.ts';
import { gradingObservationsSchema } from '../../evidence/observations.schema.ts';
import { readCallObservations } from '../../agents/read-call-observations.ts';

const path = 'agent/trajectory.json';

test('nested Codex MCP calls use retained execution times without invocation records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-native-sequence-'));
  const requirements = evalScenarioSchema.parse({
    id: 'nested',
    prompt: 'Read records.',
    requirements: [
      { id: 'learn', kind: 'mcp', match: { tool: 'learn_tools' }, expect: { success: true } },
      { id: 'read', kind: 'mcp', match: { tool: 'execute_tool' }, expect: { success: true } },
      { id: 'sequence', kind: 'sequence', steps: ['learn', 'read'] },
    ],
  }).requirements;
  try {
    await mkdir(join(root, 'agent'), { recursive: true });
    await writeFile(
      join(root, path),
      JSON.stringify({
        schema_version: '1',
        session_id: 'session',
        steps: [
          {
            step_id: 1,
            source: 'agent',
            tool_calls: [{ tool_call_id: 'parent', function_name: 'exec', arguments: {} }],
          },
        ],
      }),
    );
    await mkdir(join(root, 'agent/sessions'), { recursive: true });
    for (const [label, started, completed, expected] of [
      ['ordered', 30, 40, 'pass'],
      ['overlap', 15, 25, 'fail'],
      ['missing', undefined, undefined, 'ungradable'],
      ['invalid', 40, 30, 'ungradable'],
    ] as const) {
      const records = [
        { type: 'session_meta', payload: { id: 'session' } },
        { type: 'turn_context', payload: { turn_id: 'turn' } },
        { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'parent' } },
        ...['stdout', 'aggregated_output'].map((field) => ({
          timestamp: '2026-10-03T14:00:00Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            thread_id: 'session',
            turn_id: 'turn',
            item: {
              type: 'CommandExecution',
              id: `shell-${field}`,
              command: ['/bin/sh', '-lc', 'printf ok'],
              status: 'completed',
              [field]: 'ok',
              exit_code: 0,
            },
          },
        })),
        ...['learn_tools', 'execute_tool'].map((tool, index) => ({
          timestamp: '2026-10-03T14:00:00Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            thread_id: 'session',
            turn_id: 'turn',
            ...(index === 0
              ? { started_at_ms: 10, completed_at_ms: 20 }
              : started === undefined
                ? {}
                : { started_at_ms: started, completed_at_ms: completed }),
            item: {
              type: 'McpToolCall',
              id: `exec-${String(index)}`,
              server: 'example',
              tool,
              arguments: {},
              status: 'completed',
              result: { content: [{ type: 'text', text: 'ok' }] },
            },
          },
        })),
      ];
      await writeFile(
        join(root, 'agent/sessions/session.jsonl'),
        records.map((r) => JSON.stringify(r)).join('\n'),
      );
      const observations = await readCallObservations(
        root,
        path,
        { kind: 'mcp-stdio', server_name: 'example', command: 'example' },
        false,
        'codex',
      );
      const grade = gradeTrial(
        'run',
        'trial',
        { id: 'nested', prompt: 'Read records.', requirements },
        gradingObservationsSchema.parse({ ...observations, files: [], call_count_evidence: [] }),
      ).grade;
      expect({
        coverage: observations.call_coverage,
        limitations: observations.limitations,
      }).toStrictEqual({
        coverage: 'complete',
        limitations: [
          'Coverage applies to calls retained in agent history; activity omitted from that history cannot be detected.',
        ],
      });
      expect(
        grade.checks.findings.map(({ requirement_id, verdict }) => ({
          requirement_id,
          verdict,
        })),
        label,
      ).toStrictEqual([
        { requirement_id: 'learn', verdict: 'pass' },
        { requirement_id: 'read', verdict: 'pass' },
        { requirement_id: 'sequence', verdict: expected },
      ]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
