import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { parseJson } from '@malm/contracts';
import type * as Account from '../../account.ts';
import type * as Definition from '../setup/definition.ts';
import type * as Client from '../../client.ts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  account: vi.fn(),
  definition: vi.fn(),
  request: vi.fn(),
  run: vi.fn(),
}));

vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: boundary.account,
}));
vi.mock('../setup/definition.ts', async (original) => ({
  ...(await original<typeof Definition>()),
  readDefinition: boundary.definition,
  scopeFor: () => ({ origin: 'https://fixture.invalid', profile: 'local', organization_id: org }),
}));
vi.mock('../../client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  requestApiJson: boundary.request,
}));
vi.mock('../../../server/process.ts', () => ({ runProcess: boundary.run }));

import { registerEvaluationExecute } from '../execute-command.ts';
import { writeServerState } from '../../../server/state.ts';

const evaluation = '00000000-0000-4000-8000-000000000001';
const org = '00000000-0000-4000-8000-000000000003';
const note =
  'AI reviews, and analysis of Claude Code agents, run on the Claude plan and count against its usage limits.';
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'malm-dry-run-plan-'));
  vi.stubEnv('MALM_HOME', home);
  vi.clearAllMocks();
  await writeServerState({
    schema_version: 2,
    runtime: 'k3d',
    cluster: 'malm',
    registry: 'malm-registry',
    registry_created: false,
    status: 'ready',
    port: 3100,
    origin: 'http://127.0.0.1:3100',
    profile: 'local',
  });
  boundary.account.mockResolvedValue({
    origin: 'https://fixture.invalid',
    key: 'org-key',
    profile: 'local',
    identity: { organization: { id: org } },
  });
  boundary.request.mockResolvedValue({
    blockers: [],
    credentials: [],
    trials: [],
    resources: { cpu_millis: 1, memory_mib: 1, disk_mib: 1, pids: 1, timeout_seconds: 0 },
    preparation_timeout_seconds: 0,
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

const agents = {
  claude: { kind: 'claude', model: 'claude-sonnet-5-5', auth: { kind: 'api-key', key_env: 'K' } },
  codex: { kind: 'codex', model: 'gpt-5.5', auth: { kind: 'api-key', key_env: 'K' } },
} as const;

/** `malm eval execute --dry-run` on a local server, with the Claude plan and ChatGPT plan models given. */
const dryRun = async (
  mode: 'json' | 'human',
  agent: 'claude' | 'codex',
  { planAdded = false, chatgptModels }: { planAdded?: boolean; chatgptModels?: string[] } = {},
) => {
  boundary.run.mockImplementation((argv: string[]) =>
    Promise.resolve({
      code: 0,
      stdout: argv.includes('malm-claude-plan')
        ? planAdded
          ? 'secret/malm-claude-plan\n'
          : ''
        : argv.includes('malm-chatgpt-plan') && chatgptModels
          ? JSON.stringify(chatgptModels)
          : '',
      stderr: '',
    }),
  );
  boundary.definition.mockResolvedValue({ config: { agents: [agents[agent]] } });
  const output: string[] = [];
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk: string | Uint8Array) => {
      output.push(String(chunk));
      return true;
    });
  const program = new Command().exitOverride();
  registerEvaluationExecute(program, {
    account: () => ({ profile: 'local', allowLoopbackHttp: false }),
    mode: () => mode,
    packageRoot: home,
    sweepAfter: () => Promise.resolve(),
  });
  await program.parseAsync(['execute', '--evaluation', evaluation, '--dry-run'], { from: 'user' });
  write.mockRestore();
  return output.join('');
};

test('a dry run that would use the plan says AI reviews run on it, in JSON and for humans', async () => {
  expect(parseJson(await dryRun('json', 'claude', { planAdded: true }))).toHaveProperty(
    'data.reviews',
    note,
  );
  expect(await dryRun('human', 'claude', { planAdded: true })).toContain(`Claude plan    ${note}`);
});

test('a dry run that would not use the plan says nothing about it', async () => {
  for (const [planAdded, agent] of [
    [false, 'claude'],
    [true, 'codex'],
  ] as const) {
    expect(parseJson(await dryRun('json', agent, { planAdded }))).not.toHaveProperty(
      'data.reviews',
    );
    expect(await dryRun('human', agent, { planAdded })).not.toContain('Claude plan');
  }
});

test('a dry run refuses an agent model its plan does not accept, before any request', async () => {
  const refusal = await dryRun('json', 'codex', {
    chatgptModels: ['gpt-5.6-luna', 'gpt-6-luna'],
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refusal).toMatchObject({
    code: 'PLAN_MODEL_UNSUPPORTED',
    message: 'The ChatGPT plan does not accept gpt-5.5. It accepts: gpt-5.6-luna, gpt-6-luna.',
    details: { plan: 'chatgpt-plan', models: 'gpt-5.6-luna,gpt-6-luna' },
  });
  expect(boundary.request).not.toHaveBeenCalled();
  // The same model on the plan's list is accepted, and a Claude agent ignores the ChatGPT plan.
  expect(parseJson(await dryRun('json', 'codex', { chatgptModels: ['gpt-5.5'] }))).toHaveProperty(
    'data.dry_run',
    true,
  );
  expect(
    parseJson(await dryRun('json', 'claude', { chatgptModels: ['gpt-6-luna'] })),
  ).toHaveProperty('data.dry_run', true);
});
