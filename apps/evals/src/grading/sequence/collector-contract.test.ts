import { expect, test } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalScenarioSchema, preparedEvalCandidateSchema } from '@malm/eval-contracts';
import { candidate } from '../../execution/rerun.fixture.ts';
import { gradeTrial } from '../grade-trial.ts';
import { gradingObservationsSchema } from '../../evidence/observations.schema.ts';
import { readCallObservations } from '../../agents/read-call-observations.ts';

const path = 'agent/trajectory.json';
const writeJson = async (root: string, file: string, value: object) => {
  await mkdir(join(root, file, '..'), { recursive: true });
  await writeFile(join(root, file), JSON.stringify(value));
};

test('agent adapters preserve response-before-next-call proof, not order within a batch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-sequence-'));
  try {
    for (const agent of ['claude', 'opencode', 'codex']) {
      const functionName = (tool: string) =>
        agent === 'claude' ? `mcp__example__${tool}` : `example_${tool}`;
      const ids = ['a', 'b', 'c'];
      const tools = ['init', 'execute', 'results'];
      const calls = ids.map((id, index) => ({
        tool_call_id: id,
        function_name: functionName(tools[index] ?? ''),
        arguments: {},
      }));
      const result = (id: string) => ({
        source_call_id: id,
        content: 'ok',
        extra: {
          tool_result_is_error: false,
          tool_result_metadata: { raw_tool_result: { content: 'ok', is_error: false } },
        },
      });
      await writeJson(root, path, {
        schema_version: '1',
        session_id: 'session',
        steps: [
          {
            step_id: 1,
            source: 'agent',
            tool_calls: calls.slice(0, 2),
            observation: { results: [result('a'), result('b')] },
          },
          {
            step_id: 2,
            source: 'agent',
            tool_calls: calls.slice(2),
            observation: { results: [result('c')] },
          },
        ],
      });
      if (agent === 'opencode') {
        await writeFile(
          join(root, 'agent/opencode.txt'),
          calls
            .map((call) =>
              JSON.stringify({
                type: 'tool_use',
                part: {
                  callID: call.tool_call_id,
                  tool: call.function_name,
                  state: {
                    status: 'completed',
                    input: {},
                    output:
                      call.tool_call_id === 'b'
                        ? JSON.stringify({
                            results: [
                              {
                                kind: 'failed',
                                status: 404,
                                name: 'NotFoundError',
                                reasons: ['The requested resource could not be found'],
                              },
                            ],
                          })
                        : 'ok',
                  },
                },
              }),
            )
            .join('\n'),
        );
      }
      if (agent === 'codex') {
        await mkdir(join(root, 'agent/sessions'), { recursive: true });
        const records = [
          { type: 'session_meta', payload: { id: 'session' } },
          { type: 'turn_context', payload: { turn_id: 'turn' } },
          ...calls.flatMap((call) => [
            {
              type: 'response_item',
              payload: { type: 'function_call', call_id: call.tool_call_id },
            },
            {
              timestamp: '2026-10-03T12:00:00Z',
              type: 'event_msg',
              payload: {
                type: 'item_completed',
                item: {
                  type: 'McpToolCall',
                  id: call.tool_call_id,
                  server: 'example',
                  tool: tools[ids.indexOf(call.tool_call_id)],
                  arguments: {},
                  status: 'completed',
                  result: { content: [{ type: 'text', text: 'ok' }] },
                },
              },
            },
          ]),
        ];
        await writeFile(
          join(root, 'agent/sessions/session.jsonl'),
          records.map((record) => JSON.stringify(record)).join('\n'),
        );
      }
      const observations = await readCallObservations(
        root,
        path,
        { kind: 'mcp-stdio', server_name: 'example', command: 'example' },
        false,
        agent,
      );
      expect(
        observations.mcp.map((call) => ({
          id: call.id,
          success: call.success,
          ordering: call.ordering?.filter((position) => position.scope === path),
        })),
        agent,
      ).toStrictEqual(
        ids.map((id, index) => ({
          id: agent === 'codex' ? `session:${id}` : id,
          success: agent !== 'opencode' || id !== 'b',
          ordering: [
            {
              scope: path,
              basis: 'trace',
              started: index < 2 ? 0 : 2,
              completed: index < 2 ? 1 : 3,
              evidence: [{ path, pointer: index < 2 ? '/steps/0' : '/steps/1' }],
            },
          ],
        })),
      );
      const scenario = evalScenarioSchema.parse({
        id: 'workflow',
        prompt: 'Initialize and get results.',
        requirements: [
          { id: 'init', kind: 'mcp', match: { tool: 'init' }, expect: { success: true } },
          { id: 'results', kind: 'mcp', match: { tool: 'results' }, expect: { success: true } },
          { id: 'order', kind: 'sequence', steps: ['init', 'results'] },
        ],
      });
      const grade = (calls: typeof observations) =>
        gradeTrial(
          'run',
          'trial',
          scenario,
          gradingObservationsSchema.parse({
            ...calls,
            files: [],
            call_count_evidence: [{ path, pointer: '/steps' }],
          }),
        ).grade.checks.findings.at(-1)?.verdict;
      expect(grade(observations), agent).toStrictEqual('pass');
      if (agent === 'claude') {
        await writeJson(root, 'shell/trajectory.json', {
          schema_version: '1',
          session_id: 'shell',
          steps: [
            {
              step_id: 1,
              source: 'agent',
              tool_calls: [
                {
                  tool_call_id: 'shell',
                  function_name: 'Bash',
                  arguments: { command: 'example init' },
                },
              ],
              observation: {
                results: [
                  {
                    source_call_id: 'shell',
                    extra: {
                      tool_result_metadata: { tool_use_result: { stdout: 'ok', exitCode: 0 } },
                    },
                  },
                ],
              },
            },
          ],
        });
        const shell = await readCallObservations(
          root,
          'shell/trajectory.json',
          { kind: 'cli', command: 'example' },
          false,
          'claude',
        );
        expect(shell.cli[0]?.ordering).toStrictEqual(shell.shell[0]?.ordering);
        expect.assert(shell.cli[0]?.ordering);
      }
      const plugin = preparedEvalCandidateSchema.parse({
        kind: 'plugin',
        identity: { name: 'example' },
        source: { kind: 'npm', package: 'example', version: '1.0.0' },
        runtime: candidate.runtime,
        format: 'agent-plugins',
        root: '/plugin',
        inspection: { kind: 'plugin', skills: [], mcp_servers: ['example'], extensions: [] },
      });
      const pluginCalls = await readCallObservations(
        root,
        path,
        { kind: 'plugin' },
        false,
        agent,
        plugin,
      );
      expect(grade(pluginCalls), `${agent} plugin`).toStrictEqual('pass');
      for (const duplicate of [false, true]) {
        await writeJson(root, path, {
          schema_version: '1',
          session_id: 'session',
          steps: [
            {
              step_id: 1,
              source: 'agent',
              tool_calls: duplicate ? [calls[0], calls[0]] : [calls[0]],
              observation: { results: duplicate ? [result('a')] : [] },
            },
          ],
        });
        const incomplete = await readCallObservations(
          root,
          path,
          { kind: 'mcp-stdio', server_name: 'example', command: 'example' },
          false,
          agent,
        );
        const position = incomplete.mcp[0]?.ordering?.find((entry) => entry.scope === path);
        expect(position, `${agent} duplicate=${String(duplicate)}`).toStrictEqual(
          duplicate
            ? undefined
            : {
                scope: path,
                basis: 'trace',
                started: 0,
                completed: null,
                evidence: [{ path, pointer: '/steps/0' }],
              },
        );
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
