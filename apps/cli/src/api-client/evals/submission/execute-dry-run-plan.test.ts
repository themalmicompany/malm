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
    allowance_basis: { token_basis: 'uncapped' },
    preparation_timeout_seconds: 0,
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

/** `malm eval execute --dry-run` on a local server, with or without the plan added. */
const dryRun = async (mode: 'json' | 'human', planAdded: boolean, agent: 'claude' | 'codex') => {
  boundary.run.mockResolvedValue({
    code: 0,
    stdout: planAdded ? 'secret/malm-claude-plan\n' : '',
    stderr: '',
  });
  boundary.definition.mockResolvedValue({ config: { agents: [{ kind: agent }] } });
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
  expect(parseJson(await dryRun('json', true, 'claude'))).toHaveProperty('data.reviews', note);
  expect(await dryRun('human', true, 'claude')).toContain(`Claude plan    ${note}`);
});

test('a dry run that would not use the plan says nothing about it', async () => {
  for (const [planAdded, agent] of [
    [false, 'claude'],
    [true, 'codex'],
  ] as const) {
    expect(parseJson(await dryRun('json', planAdded, agent))).not.toHaveProperty('data.reviews');
    expect(await dryRun('human', planAdded, agent)).not.toContain('Claude plan');
  }
});
