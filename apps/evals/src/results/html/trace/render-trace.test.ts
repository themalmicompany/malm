import { expect, test } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarborTrajectory } from '../../../evidence/harbor/schemas/trajectory.schema.ts';
import type { ReportTrial } from '../state/html-format.ts';
import { renderRecordedTrace, renderTrace } from './render-trace.ts';
import { savedEnvironmentSchema } from './render-trace.schema.ts';
import { trial as reportTrial } from '../fixtures/render-trial-summary.fixture.ts';
const trajectory = (steps: HarborTrajectory['steps']): HarborTrajectory => ({
  schema_version: '1',
  session_id: 'synthetic',
  steps,
});

test('retained system and environment context is visible, while absent instructions are not invented', () => {
  const absent = renderRecordedTrace(
    trajectory([{ step_id: 1, source: 'user', message: 'Find an item.' }]),
  );
  expect(absent).toMatch(/System instructions[\s\S]*Not retained/u);
  const recorded = renderRecordedTrace(
    trajectory([
      { step_id: 1, source: 'system', message: 'Use read-only tools.' },
      {
        step_id: 2,
        source: 'user',
        message: '<environment_context>working directory: /workspace</environment_context>',
      },
    ]),
  );
  expect(recorded).toMatch(/System instructions[\s\S]*Use read-only tools/u);
  expect(recorded).toMatch(/<strong>user<\/strong>[\s\S]*working directory: \/workspace/u);
  expect(recorded).not.toMatch(/Environment context/u);
  expect(recorded).not.toMatch(/Not retained|<details/u);
});

test('environment context shows only the saved working directory and escapes its content', () => {
  const output = renderRecordedTrace(trajectory([]), [], '', '/custom/<workspace>');
  expect(output).toMatch(
    /Environment context[\s\S]*Working directory[\s\S]*\/custom\/&lt;workspace&gt;/u,
  );
  expect(output).not.toMatch(/Network access|Read and write|Etc\/UTC|<workspace>/u);
});

test('saved environment follows opening instructions and precedes the user task', () => {
  const output = renderRecordedTrace(
    trajectory([
      { step_id: 1, source: 'system', message: 'Recorded instructions' },
      { step_id: 2, source: 'user', message: 'Recorded task' },
    ]),
    [],
    '',
    '/recorded',
  );
  expect(output).toMatch(/Recorded instructions[\s\S]*Environment context[\s\S]*Recorded task/u);
});

test('trace preserves recorded order, text, call attribution and missing observations', () => {
  const output = renderRecordedTrace(
    trajectory([
      {
        step_id: 1,
        source: 'user',
        timestamp: '2026-01-02T03:04:05Z',
        message: '<script>first</script>\nnext',
      },
      {
        step_id: 2,
        source: 'agent',
        tool_calls: [
          {
            tool_call_id: 'call-a',
            function_name: 'Bash',
            arguments: { command: 'example --help\nsecond line', description: 'Read usage' },
          },
          { tool_call_id: 'call-b', function_name: 'native_tool', arguments: {} },
        ],
      },
      {
        step_id: 3,
        source: 'agent',
        observation: {
          results: [
            { source_call_id: 'call-a', content: 'response <b>text</b>' },
            { source_call_id: 'orphan' },
          ],
        },
      },
    ]),
  );
  expect(output).toMatch(/02 Jan 2026/u);
  expect(output).not.toMatch(/recorded steps?/u);
  expect(output).toMatch(/&lt;script&gt;first&lt;\/script&gt;\nnext/u);
  expect(output).toMatch(/class="trace-call"[\s\S]*example --help/u);
  expect(output).not.toMatch(/<details|<summary|Recorded task trace/u);
  expect(output).toMatch(/example --help\\nsecond line/u);
  expect(output).toMatch(/native_tool/u);
  expect(output).toMatch(/call-b[^<]*: response unavailable/u);
  expect(output).not.toMatch(/call-a[^<]*: response unavailable/u);
  expect(output).toMatch(/Result for orphan/u);
  expect(output).toMatch(/Response body unavailable/u);
  const group = output.match(/class="trace-call"[\s\S]*?<\/section>/u)?.[0] ?? '';
  expect(group).toMatch(/response &lt;b&gt;text&lt;\/b&gt;/u);
  expect(output.split('response &lt;b&gt;').length).toStrictEqual(2);
});

test('trace removes complete authorization headers, cookies and quoted assignments', () => {
  const credentials = [
    'Authorization: Basic synthetic-auth-value',
    'Cookie: session=synthetic-cookie-value; other=second-cookie-value',
    'PASSWORD="synthetic secret with spaces"',
    'UNLEASH_PAT=synthetic-unleash-pat',
    'Authorization: "Basic quoted-header-value"',
    'Cookie: "session=quoted-header-cookie"',
    "curl -H 'Authorization: Basic quoted-auth-value' -H 'Cookie: session=quoted-cookie-value'",
  ].join('\n');
  const output = renderRecordedTrace(
    trajectory([
      {
        step_id: 1,
        source: 'agent',
        message: credentials,
        tool_calls: [
          { tool_call_id: 'a', function_name: 'Bash', arguments: { command: credentials } },
        ],
      },
    ]),
  );
  for (const secret of [
    'synthetic-auth-value',
    'synthetic-cookie-value',
    'second-cookie-value',
    'synthetic secret with spaces',
    'secret with spaces',
    'synthetic-unleash-pat',
    'quoted-auth-value',
    'quoted-cookie-value',
    'quoted-header-value',
    'quoted-header-cookie',
  ]) {
    expect.assert(!output.includes(secret), `Credential remained: ${secret}`);
  }
});

test('trace formats recorded dates and UTC times without presentational dot separators', () => {
  const output = renderRecordedTrace(
    trajectory([
      {
        step_id: 1,
        source: 'agent',
        timestamp: '2026-02-03T04:05:06.789+02:00',
        message: 'Recorded · message',
        tool_calls: [{ tool_call_id: 'a', function_name: 'tool', arguments: {} }],
      },
    ]),
  );
  expect(output).toMatch(/03 Feb 2026/u);
  expect(output).toMatch(/02:05:06.789 UTC/u);
  expect(output).toMatch(/Recorded · message/u);
  expect(output.split(' · ').length).toStrictEqual(2);
});

test('trace redacts known values and structured, quoted and shell credentials before escaping', () => {
  const output = renderRecordedTrace(
    trajectory([
      {
        step_id: 1,
        source: 'agent',
        message:
          'known-value {"api_key":"json-value","UNLEASH_PAT":"json-pat-value"} --token "shell value" --password=plain-value Bearer bearer-value',
        tool_calls: [
          {
            tool_call_id: 'x',
            function_name: 'exec',
            arguments: {
              input: 'echo known-value --token "nested shell value"',
              nested: {
                access_token: 'nested-value',
                Authorization: 'auth-value',
                UNLEASH_PAT: 'structured-pat-value',
              },
            },
          },
        ],
      },
    ]),
    ['known-value'],
  );
  for (const secret of [
    'known-value',
    'json-value',
    'json-pat-value',
    'structured-pat-value',
    'shell value',
    'plain-value',
    'bearer-value',
    'nested-value',
    'auth-value',
    'nested shell value',
  ]) {
    expect.assert(!output.includes(secret));
  }
  expect(output).toMatch(/REDACTED/u);
});

test('trace labels use recorded commands and retain the full command in details', () => {
  const command = `example ${'x'.repeat(180)}\nsecond command`;
  const output = renderRecordedTrace(
    trajectory([
      {
        step_id: 1,
        source: 'agent',
        timestamp: 'invalid',
        tool_calls: [
          { tool_call_id: 'a', function_name: 'exec_command', arguments: { cmd: command } },
        ],
      },
    ]),
  );
  expect(output).toMatch(/<h4>example x+…<\/h4>/u);
  expect.assert(output.includes(command.replaceAll('\n', '\\n')));
  expect(output).not.toMatch(/Invalid Date|datetime="invalid"/u);
});

test('trace states its display limits without truncating before redaction', () => {
  const output = renderRecordedTrace(
    trajectory(
      Array.from({ length: 201 }, (_, index) => ({
        step_id: index,
        source: 'agent',
        message: 'x'.repeat(20000),
      })),
    ),
  );
  expect(output).toMatch(/truncated/u);
  expect(output).toMatch(/omitted/u);
  expect.assert(output.length < 600000);
});

test('trace reads saved evidence and environment references, and handles unavailable sources', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-trace-'));
  const entry: ReportTrial = {
    ...reportTrial(),
    trial: {
      trial_id: 'trial-1',
      execution_id: 'eval-test',
      attempt: 1,
      scenario_id: 'test',
      coding_agent_index: 0,
      repetition: 1,
      status: 'completed',
    },
    grade_status: 'unavailable',
    coding_agent: {
      kind: 'codex',
      model: 'test',
      auth: { kind: 'api-key', key_env: 'TEST_KEY' },
    },
    scenario: { id: 'test', prompt: 'Test', requirements: [] },
    grade: null,
    grades: [],
    result: 'not_graded',
    evidence: {
      preparation: null,
      harbor: {
        status: 'available',
        result: 'result.json',
        reason: null,
        failure: null,
        task_history: { path: 'evidence/trajectory.json', status: 'available', reason: null },
        warnings: [],
        steps: { task: null, debrief: null },
        references: {},
        coverage: { taskArtifacts: 'unavailable', debriefArtifacts: 'unavailable' },
        artifacts: [],
      },
    },
  };
  const previousApiToken = process.env['API_TOKEN'];
  process.env['API_TOKEN'] = 'saved-secret';
  try {
    expect(await renderTrace(directory, entry)).toMatch(/unavailable.*missing/su);
    await mkdir(join(directory, 'evidence'));
    await writeFile(
      join(directory, 'execution.json'),
      JSON.stringify({ config: { env: { API_TOKEN: { kind: 'env', from_env: 'API_TOKEN' } } } }),
    );
    await writeFile(
      join(directory, 'evidence/trajectory.json'),
      JSON.stringify(trajectory([{ step_id: 1, source: 'agent', message: 'saved-secret' }])),
    );
    const output = await renderTrace(directory, entry);
    expect(output).toMatch(/REDACTED/u);
    expect(output).not.toMatch(/recorded steps?/u);
    expect(output).not.toMatch(/saved-secret/u);
    entry.evidence.harbor = { status: 'unavailable', reason: 'No runtime directory was recorded.' };
    expect(await renderTrace(directory, entry)).toMatch(/No runtime directory was recorded/u);
  } finally {
    if (previousApiToken === undefined) {
      delete process.env['API_TOKEN'];
    } else {
      process.env['API_TOKEN'] = previousApiToken;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test('saved environment keeps the current auth shape and fails closed on rejected metadata', () => {
  const current = savedEnvironmentSchema.parse({
    config: {
      agents: [
        {
          kind: 'opencode',
          model: 'acme/agent',
          auth: { kind: 'api-key', key_env: 'ACME_KEY' },
        },
      ],
    },
  });
  expect(current.config.agents).toStrictEqual([
    {
      kind: 'opencode',
      model: 'acme/agent',
      auth: { kind: 'api-key', key_env: 'ACME_KEY' },
    },
  ]);
  expect(() =>
    savedEnvironmentSchema.parse({
      config: { agents: [{ kind: 'codex', model: 'gpt-5' }] },
    }),
  ).toThrow();
});

test('renderTrace refuses to render when redaction metadata is malformed and no safe list is supplied', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-trace-redact-'));
  const entry: ReportTrial = {
    ...reportTrial(),
    trial: {
      trial_id: 'trial-1',
      execution_id: 'eval-test',
      attempt: 1,
      scenario_id: 'test',
      coding_agent_index: 0,
      repetition: 1,
      status: 'completed',
    },
    grade_status: 'unavailable',
    coding_agent: {
      kind: 'codex',
      model: 'test',
      auth: { kind: 'api-key', key_env: 'TEST_KEY' },
    },
    scenario: { id: 'test', prompt: 'Test', requirements: [] },
    grade: null,
    grades: [],
    result: 'not_graded',
    evidence: {
      preparation: null,
      harbor: {
        status: 'available',
        result: 'result.json',
        reason: null,
        failure: null,
        task_history: { path: 'evidence/trajectory.json', status: 'available', reason: null },
        warnings: [],
        steps: { task: null, debrief: null },
        references: {},
        coverage: { taskArtifacts: 'unavailable', debriefArtifacts: 'unavailable' },
        artifacts: [],
      },
    },
  };
  try {
    await mkdir(join(directory, 'evidence'));
    await writeFile(
      join(directory, 'evidence/trajectory.json'),
      JSON.stringify(trajectory([{ step_id: 1, source: 'agent', message: 'leaked-secret' }])),
    );
    // Malformed metadata: execution.json is present but does not match the saved environment schema.
    await writeFile(join(directory, 'execution.json'), JSON.stringify({ not_config: true }));
    const output = await renderTrace(directory, entry);
    expect(output).toMatch(/Trace unavailable/u);
    expect(output).not.toMatch(/leaked-secret/u);
    // The same evidence renders when the caller supplies an explicit safe redaction list.
    const explicit = await renderTrace(directory, entry, '', undefined, ['leaked-secret']);
    expect(explicit).toMatch(/REDACTED/u);
    expect(explicit).not.toMatch(/leaked-secret/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
