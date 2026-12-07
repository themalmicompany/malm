import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsonObjectSchema } from '@malm/contracts';
import { evaluationSchema, evaluationSetupConfigSchema } from '@malm/eval-contracts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as Account from './api-client/account.ts';
import { loadAccount, saveAccount } from './api-client/account.ts';
import type * as Definition from './api-client/evals/setup/definition.ts';
import { readDefinition } from './api-client/evals/setup/definition.ts';
import type * as ClaudeConnection from './claude-plan/connection.ts';
import type * as ClaudeToken from './claude-plan/container-token.ts';
import type * as PlanSecret from './api-client/evals/submission/plan-secret.ts';
import { createCli } from './cli.ts';
import { printError } from './presentation.ts';

vi.mock('./api-client/account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: vi.fn(),
  saveAccount: vi.fn(),
}));
vi.mock('./api-client/evals/setup/definition.ts', async (original) => ({
  ...(await original<typeof Definition>()),
  readDefinition: vi.fn(),
}));
// The command guards are the subject here; never spawn a real agent CLI.
vi.mock('./claude-plan/connection.ts', async (original) => ({
  ...(await original<typeof ClaudeConnection>()),
  disconnectClaudePlan: vi.fn(),
  statusClaudePlan: vi.fn(),
}));
vi.mock('./claude-plan/container-token.ts', async (original) => ({
  ...(await original<typeof ClaudeToken>()),
  readClaudeContainerToken: vi.fn(),
  saveClaudeContainerToken: vi.fn(),
}));
const planSecret = vi.hoisted(() => ({ sweep: vi.fn(() => Promise.resolve({ deleted: 0 })) }));
vi.mock('./api-client/evals/submission/plan-secret.ts', async (original) => ({
  ...(await original<typeof PlanSecret>()),
  sweepTerminalPlanSecrets: planSecret.sweep,
}));

const saved = vi.mocked(saveAccount);
const loaded = vi.mocked(loadAccount);
const definition = vi.mocked(readDefinition);

const organization = {
  id: '10000000-0000-4000-8000-000000000001',
  name: 'Acme',
  status: 'active' as const,
};
const account: Awaited<ReturnType<typeof loadAccount>> = {
  origin: 'https://api.malmhq.com',
  profile: 'default',
  key: 'malm_fixture_key',
  identity: { actor: { kind: 'api-key', id: 'key_fixture' }, organization },
};

const collect = (target: string[]) => (chunk: string | Uint8Array) => {
  target.push(String(chunk));
  return true;
};

const runCli = async (argv: string[]) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(collect(stdout));
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(collect(stderr));
  try {
    const program = createCli('/unused-package-root');
    await program.parseAsync(['--json', ...argv], { from: 'user' });
  } catch (error) {
    printError(error instanceof Error ? error : new Error('non-error failure'), 'json');
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  return { stdout: stdout.join(''), stderr: stderr.join(''), exitCode };
};

const parse = (stdout: string) => jsonObjectSchema.parse(JSON.parse(stdout));
const failure = (stdout: string) => parse(stdout)['error'];

beforeEach(() => {
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('MALM_HOME', join(tmpdir(), 'malm-commands-fixture-home'));
  loaded.mockResolvedValue(account);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  saved.mockReset();
  loaded.mockReset();
  definition.mockReset();
  planSecret.sweep.mockReset();
  planSecret.sweep.mockResolvedValue({ deleted: 0 });
});

test('--version reports the version under a version key', async () => {
  const result = await runCli(['--version']);
  expect(parse(result.stdout.split('\n')[0] ?? '')).toStrictEqual({
    schema_version: '2.0.0',
    ok: true,
    data: { version: 'fixture' },
  });
});

test('plan rejects an agent other than claude before touching a credential', async () => {
  const result = await runCli(['plan', 'connect', 'codex', '--container-token']);
  expect(failure(result.stdout)).toMatchObject({ code: 'INVALID_ARGUMENTS' });
  expect(result.stderr).toBe('');
});

test('analysis commands leave terminal plan Secrets to execute, watch and cancel', async () => {
  loaded.mockRejectedValueOnce(new Error('stop before the network'));
  await runCli([
    'analysis',
    'list',
    '--evaluation',
    organization.id,
    '--execution',
    organization.id,
  ]);
  expect(planSecret.sweep).not.toHaveBeenCalled();
});

test('login --api-key-env refuses a malformed environment variable name', async () => {
  const result = await runCli(['login', '--api-key-env', '1NOT_A_NAME']);
  expect(failure(result.stdout)).toMatchObject({ code: 'INVALID_ARGUMENTS' });
  expect(result.exitCode).toBe(2);
  expect(saved).not.toHaveBeenCalled();
});

test('login --api-key-env distinguishes a missing variable from an empty one', async () => {
  vi.stubEnv('MALM_TEST_LOGIN_KEY', undefined);
  const missing = await runCli(['login', '--api-key-env', 'MALM_TEST_LOGIN_KEY']);
  vi.stubEnv('MALM_TEST_LOGIN_KEY', '   ');
  const empty = await runCli(['login', '--api-key-env', 'MALM_TEST_LOGIN_KEY']);
  expect(failure(missing.stdout)).toMatchObject({
    code: 'INVALID_ARGUMENTS',
    message: 'The MALM_TEST_LOGIN_KEY environment variable is not set.',
  });
  expect(failure(empty.stdout)).toMatchObject({
    code: 'INVALID_ARGUMENTS',
    message: 'The MALM_TEST_LOGIN_KEY environment variable is empty.',
  });
  expect([missing.exitCode, empty.exitCode]).toStrictEqual([2, 2]);
  expect(saved).not.toHaveBeenCalled();
});

test('login --api-key-env verifies the trimmed key and never prints it', async () => {
  vi.stubEnv('MALM_TEST_LOGIN_KEY', ' malm_fixture_key_value \n');
  const identity: Awaited<ReturnType<typeof saveAccount>> = {
    profile: 'team',
    origin: 'https://api.malmhq.com',
    actor: { kind: 'api-key', id: 'key_fixture' },
    organization,
  };
  saved.mockResolvedValue(identity);
  const result = await runCli([
    'login',
    '--api-key-env',
    'MALM_TEST_LOGIN_KEY',
    '--profile',
    'team',
  ]);
  expect(saved).toHaveBeenCalledWith(
    expect.objectContaining({ profile: 'team' }),
    'malm_fixture_key_value',
    'MALM_TEST_LOGIN_KEY',
  );
  expect(parse(result.stdout)).toMatchObject({
    ok: true,
    data: { actor: { kind: 'api-key', id: 'key_fixture' }, profile: 'team' },
  });
  expect(result.stdout).not.toContain('malm_fixture_key_value');
  expect(result.stderr).not.toContain('malm_fixture_key_value');
});

test('eval show reads one saved evaluation selected by --evaluation', async () => {
  const config = evaluationSetupConfigSchema.parse({
    name: 'Acme Search CLI',
    company: {
      id: 'acme',
      name: 'Acme, Inc.',
      product: { id: 'acme-search', name: 'Acme Search' },
    },
    source: { kind: 'npm', package: '@acme/search-cli', version: '1.4.2' },
    interface: { kind: 'cli', command: 'acme' },
    env: { ANTHROPIC_API_KEY: { kind: 'env', from_env: 'ANTHROPIC_API_KEY' } },
    agents: [
      {
        kind: 'claude',
        model: 'claude-sonnet-5-5',
        auth: { kind: 'api-key', key_env: 'ANTHROPIC_API_KEY' },
      },
    ],
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'find-invoice',
        prompt: 'Find last month’s unpaid invoice.',
        requirements: [{ id: 'few-calls', kind: 'call-limit', max_calls: 6 }],
      },
    ],
  });
  const evaluation = evaluationSchema.parse({
    id: '10000000-0000-4000-8000-000000000002',
    org_id: organization.id,
    name: config.name,
    config: { ...config, evaluation_id: '10000000-0000-4000-8000-000000000002' },
    revision: 4,
    created_by: { kind: 'api-key', id: 'key_fixture' },
    created_at: '2026-12-03T00:00:00.000Z',
    updated_at: '2026-12-03T00:00:00.000Z',
  });
  definition.mockResolvedValue(evaluation);
  const result = await runCli(['eval', 'show', '--evaluation', evaluation.id]);
  expect(definition).toHaveBeenCalledWith(
    expect.objectContaining({ origin: account.origin }),
    evaluation.id,
  );
  expect(parse(result.stdout)).toMatchObject({
    ok: true,
    data: { id: evaluation.id, name: 'Acme Search CLI', revision: 4 },
  });
});

test('eval show refuses a malformed evaluation id before a request', async () => {
  const result = await runCli(['eval', 'show', '--evaluation', 'not-a-uuid']);
  expect(failure(result.stdout)).toMatchObject({ code: 'INVALID_ARGUMENTS' });
  expect(definition).not.toHaveBeenCalled();
});

test('execution list and show refuse malformed ids before a request', async () => {
  const list = await runCli(['execution', 'list', '--evaluation', 'not-a-uuid']);
  const show = await runCli([
    'execution',
    'show',
    '--evaluation',
    '10000000-0000-4000-8000-000000000002',
    '--execution',
    'not-a-uuid',
  ]);
  for (const result of [list, show]) {
    expect(failure(result.stdout)).toMatchObject({ code: 'EXECUTION_OPTIONS_INVALID' });
  }
  expect(loaded).not.toHaveBeenCalled();
});
