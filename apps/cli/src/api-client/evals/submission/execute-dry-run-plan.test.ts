import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Account from '../../account.ts';
import type * as Definition from '../setup/definition.ts';
import type * as Client from '../../client.ts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const boundary = vi.hoisted(() => ({ account: vi.fn(), request: vi.fn(), token: vi.fn() }));

vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: boundary.account,
}));
vi.mock('../setup/definition.ts', async (original) => ({
  ...(await original<typeof Definition>()),
  scopeFor: () => ({ origin: 'https://fixture.invalid', profile: 'local', organization_id: org }),
}));
vi.mock('../../client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  requestApiJson: boundary.request,
}));
vi.mock('../../../claude-plan/container-token.ts', () => ({
  readClaudeContainerTokenForRun: boundary.token,
}));

import { executeEvaluation } from './execute.ts';
import { writeServerState } from '../../../server/state.ts';

const evaluation = '00000000-0000-4000-8000-000000000001';
const org = '00000000-0000-4000-8000-000000000003';
const sentinel = `sk-ant-oat01-${'a'.repeat(80)}-plan-token-sentinel`;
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
  boundary.request.mockResolvedValue({ blockers: [] });
  boundary.token.mockResolvedValue(sentinel);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

test('a plan dry run says AI reviews run on the Claude plan, without the token', async () => {
  const output = await executeEvaluation(
    { profile: 'local', allowLoopbackHttp: false },
    { evaluation, dryRun: true, claudePlan: true },
  );
  expect(output).toStrictEqual({
    evaluation_id: evaluation,
    organization_id: org,
    dry_run: true,
    blockers: [],
    reviews:
      'AI reviews, and analysis of Claude Code agents, run on the Claude plan and count against its usage limits.',
  });
  expect(JSON.stringify(output)).not.toContain(sentinel);
});

test('a key dry run says nothing about the plan', async () => {
  const output = await executeEvaluation(
    { profile: 'local', allowLoopbackHttp: false },
    { evaluation, dryRun: true },
  );
  expect(output).toStrictEqual({
    evaluation_id: evaluation,
    organization_id: org,
    dry_run: true,
    blockers: [],
  });
  expect(boundary.token).not.toHaveBeenCalled();
});
