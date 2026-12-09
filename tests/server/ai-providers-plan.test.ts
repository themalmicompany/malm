import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import type * as Account from '../../apps/cli/src/api-client/account.ts';
import type * as Client from '../../apps/cli/src/api-client/client.ts';
import type * as Definition from '../../apps/cli/src/api-client/evals/setup/definition.ts';
import { jsonHash } from '../../apps/cli/src/api-client/evals/setup/definition.ts';
import type * as PlanSecret from '../../apps/cli/src/api-client/evals/submission/plan-secret.ts';
import { commandInputError, createCli } from '../../apps/cli/src/cli.ts';
import type * as Process from '../../apps/cli/src/server/process.ts';
import { executionPostSchema } from './ai-providers.fixture.schema.ts';
import { useServerEnvironment } from './server.fixture.ts';
import { cli, cluster, output, seedServer, sonnet } from './ai-providers.fixture.ts';

const fake = vi.hoisted(() => ({
  run: vi.fn<typeof Process.runProcess>(),
  account: vi.fn(),
  definition: vi.fn(),
  request: vi.fn(),
  read: vi.fn(),
}));
vi.mock('../../apps/cli/src/server/process.ts', async (original) => ({
  ...(await original<typeof Process>()),
  runProcess: fake.run,
}));
// The API is out of scope: execute's own decisions and kubectl calls are the subject.
vi.mock('../../apps/cli/src/api-client/account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: fake.account,
}));
vi.mock('../../apps/cli/src/api-client/evals/setup/definition.ts', async (original) => ({
  ...(await original<typeof Definition>()),
  readDefinition: fake.definition,
}));
vi.mock('../../apps/cli/src/api-client/client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  requestApiJson: fake.request,
  readApiJson: fake.read,
}));
vi.mock('../../apps/cli/src/api-client/evals/submission/plan-secret.ts', async (original) => ({
  ...(await original<typeof PlanSecret>()),
  sweepTerminalPlanSecrets: () => Promise.resolve({ deleted: 0 }),
}));

useServerEnvironment();

const token = `sk-ant-oat01-${'p'.repeat(80)}-plan-token-sentinel`;
const org = '00000000-0000-4000-8000-0000000000a1';
const evaluation = '00000000-0000-4000-8000-0000000000a2';
const firstExecution = '00000000-0000-4000-8000-0000000000a3';
const secondExecution = '00000000-0000-4000-8000-0000000000a4';
const tokenFile = () =>
  join(process.env['MALM_HOME'] ?? '', 'agents', 'claude', 'default', 'oauth-token');

/** The execution the API accepts for each POSTed request, in order. */
const acceptRequests = () => {
  const bodies: Array<{ auth?: unknown }> = [];
  fake.request.mockImplementation(() => {
    const { json } = executionPostSchema.parse(fake.request.mock.lastCall?.[4]);
    bodies.push(json);
    return Promise.resolve({
      id: bodies.length === 1 ? firstExecution : secondExecution,
      org_id: org,
      evaluation_id: evaluation,
      status: 'queued',
      selected_trials: [],
      cancel_requested_at: null,
      input_manifest: { sha256: json.input_sha256, revision: 1 },
      work_request: {
        request_id: json.request_id,
        request_hash: jsonHash(json),
        action: 'execute',
        action_revision: 1,
      },
    });
  });
  return bodies;
};

beforeEach(() => {
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  output.length = 0;
  fake.account.mockResolvedValue({
    origin: 'http://127.0.0.1:3100',
    profile: 'local',
    key: 'malm_fixture_key',
    identity: { organization: { id: org, name: 'Acme', status: 'active' } },
  });
  fake.definition.mockResolvedValue({
    id: evaluation,
    org_id: org,
    revision: 1,
    config: { agents: [{ kind: 'claude' }] },
  });
  fake.read.mockResolvedValue({ key: 'inputs', sha256: 'a'.repeat(64), bytes: 1, revision: 1 });
});

const execute = () => cli(['--profile', 'local', 'eval', 'execute', '--evaluation', evaluation]);

test('a Claude plan added on a running server runs Claude agents with no key, then is removed', async () => {
  await seedServer();
  const { state, calls, inputs } = cluster(fake.run, { plan: false });
  const bodies = acceptRequests();
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', token);
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-fake-anthropic-key');

  expect(await cli(['ai-providers', 'add', 'claude-plan', '--from-env'])).toStrictEqual({
    schema_version: '2.0.0',
    ok: true,
    next: 'Run malm ai-providers list to check every provider, then malm eval list and malm eval execute --evaluation <id> to use them.',
    data: {
      provider: 'claude-plan',
      action: 'added',
      models: [sonnet],
      gateway: 'reloaded',
      controller: 'present',
    },
  });
  expect(state.planToken).toBe(token);
  expect(await readFile(tokenFile(), 'utf8')).toBe(token);
  expect((await stat(tokenFile())).mode & 0o777).toBe(0o600);
  expect(state.values.api).toStrictEqual({ executionModels: [sonnet], reviewModels: [] });
  expect(await cli(['ai-providers', 'list'])).toStrictEqual({
    schema_version: '2.0.0',
    ok: true,
    next: 'Add or replace a key or the Claude plan with malm ai-providers add <anthropic|openai|deepseek|claude-plan>.',
    data: {
      providers: [
        { provider: 'anthropic', state: 'not_configured', models: [] },
        { provider: 'openai', state: 'not_configured', models: [] },
        { provider: 'deepseek', state: 'not_configured', models: [] },
        { provider: 'claude-plan', state: 'configured', models: [sonnet] },
      ],
      review_models: [],
    },
  });

  // No Anthropic key: the Claude agent runs on the plan, with its own Secret from stdin.
  expect(await execute()).toMatchObject({ ok: true });
  expect(bodies[0]?.auth).toStrictEqual({ method: 'claude-plan' });
  expect(state.executionSecrets).toStrictEqual({ [`malm-plan-${firstExecution}`]: token });

  // An Anthropic key wins over the plan.
  await cli(['ai-providers', 'add', 'anthropic', '--from-env']);
  expect(await execute()).toMatchObject({ ok: true });
  expect(bodies[1]?.auth).toBeUndefined();
  expect(Object.keys(state.executionSecrets)).toHaveLength(1);

  // Removing the key keeps the plan's model served; removing the plan then drops it.
  await cli(['ai-providers', 'remove', 'anthropic', '--yes']);
  expect(state.values.api).toStrictEqual({ executionModels: [sonnet], reviewModels: [] });
  // A controller that stopped mid-analysis left its copy of the token behind.
  state.analysisCopies = ['malm-analysis-plan-00000000-0000-4000-8000-000000000009'];
  expect(await cli(['ai-providers', 'remove', 'claude-plan', '--yes'])).toStrictEqual({
    schema_version: '2.0.0',
    ok: true,
    next: 'Run malm ai-providers list to check which providers remain.',
    data: { provider: 'claude-plan', removed: true, gateway: 'reloaded' },
  });
  expect(state.planToken).toBeUndefined();
  expect(state.analysisCopies).toStrictEqual([]);
  await expect(stat(tokenFile())).rejects.toMatchObject({ code: 'ENOENT' });
  expect(state.values.api).toStrictEqual({ executionModels: [], reviewModels: [] });

  // The token reached kubectl only on stdin, and nothing printed it.
  expect(
    inputs.filter((input) => input?.includes(Buffer.from(token).toString('base64'))),
  ).toHaveLength(2);
  expect([...calls.flat(), ...output].join('\n')).not.toContain(token);
});

test('a token file left without the cluster Secret never runs a Claude agent on the plan', async () => {
  await seedServer();
  const { state } = cluster(fake.run, { plan: false });
  const bodies = acceptRequests();
  // A file kept after the server was recreated: the plan is not added there.
  await mkdir(dirname(tokenFile()), { recursive: true });
  await writeFile(tokenFile(), token, { mode: 0o600 });

  expect(await execute()).toMatchObject({ ok: true });
  expect(bodies[0]?.auth).toBeUndefined();
  expect(state.executionSecrets).toStrictEqual({});
});

test('an eval with no Claude agent runs with the plan added and no token file on this machine', async () => {
  await seedServer();
  const { state } = cluster(fake.run, { plan: true });
  const bodies = acceptRequests();
  fake.definition.mockResolvedValue({
    id: evaluation,
    org_id: org,
    revision: 1,
    config: { agents: [{ kind: 'codex' }] },
  });

  expect(await execute()).toMatchObject({ ok: true });
  expect(bodies[0]?.auth).toBeUndefined();
  expect(state.executionSecrets).toStrictEqual({});
});

test('the old plan commands and the execute flag are gone', async () => {
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  for (const argv of [
    ['plan', 'connect', 'claude', '--container-token'],
    ['eval', 'execute', '--evaluation', evaluation, '--claude-plan'],
  ]) {
    const program = createCli('/unused');
    const error = await program.parseAsync(argv, { from: 'user' }).then(
      () => undefined,
      (failure: Parameters<typeof commandInputError>[1]) => failure,
    );
    expect.assert(error !== undefined);
    // Commander itself refuses the input, before any command runs.
    const failure = commandInputError(program, error);
    expect(failure.code).toBe('INVALID_ARGUMENTS');
    expect(failure.details?.['cause_code']).toMatch(/^commander\./u);
  }
  expect(fake.request).not.toHaveBeenCalled();
});

test('add claude-plan refuses during an active execution before reading the token', async () => {
  await seedServer();
  const { state } = cluster(fake.run, { active: 'ev-1 ex-1\n', plan: false });

  expect(
    await cli(['ai-providers', 'add', 'claude-plan', '--from-env', 'UNSET_TOKEN']),
  ).toMatchObject({
    error: { code: 'AI_PROVIDER_ACTIVE_EXECUTIONS' },
  });
  expect(state.planToken).toBeUndefined();
  await expect(stat(tokenFile())).rejects.toMatchObject({ code: 'ENOENT' });
});
