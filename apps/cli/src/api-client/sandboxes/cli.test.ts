import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { randomUUID as uuid } from 'node:crypto';
import { jsonObjectSchema, sandboxSettingsSchema } from '@malm/contracts';
import { createCli } from '../../cli.ts';
import type * as accountModule from '../account.ts';
import type * as apiClientModule from '../client.ts';

const boundary = vi.hoisted(() => ({
  account: vi.fn<typeof accountModule.loadAccount>(),
  request:
    vi.fn<(...args: Parameters<typeof apiClientModule.requestApiJson>) => Promise<unknown>>(),
}));
vi.mock('../account.ts', async (original) => ({
  ...(await original<typeof accountModule>()),
  loadAccount: boundary.account,
}));
vi.mock('../client.ts', async (original) => ({
  ...(await original<typeof apiClientModule>()),
  requestApiJson: boundary.request,
}));

Object.defineProperty(globalThis, 'MALM_CLI_VERSION', {
  value: '0.0.0-test',
  configurable: true,
});

const origin = 'https://fixture.invalid';
const org = uuid();
const account = {
  origin,
  profile: 'default',
  key: 'fixture-key',
  identity: {
    actor: { kind: 'api-key' as const, id: 'fixture-key-id' },
    organization: { id: org, name: 'Fixture', status: 'active' as const },
  },
};
const settings = (provider: string, secret: string | null) =>
  sandboxSettingsSchema.parse({
    selection: { provider, secret },
    providers: [
      { provider: 'kubernetes', verified: true },
      { provider: 'e2b', verified: false },
    ],
  });

const collect = (target: string[]) => (chunk: string | Uint8Array) => {
  target.push(String(chunk));
  return true;
};

const run = async (...args: string[]) => {
  const stdout: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(collect(stdout));
  try {
    await createCli('/unused').parseAsync(['--json', 'sandboxes', ...args], { from: 'user' });
  } finally {
    out.mockRestore();
  }
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  return { result: jsonObjectSchema.parse(JSON.parse(stdout.join(''))), exitCode };
};

beforeEach(() => {
  boundary.account.mockResolvedValue(account);
});

afterEach(() => {
  vi.resetAllMocks();
});

test('list reads the organization sandbox and names the next step', async () => {
  boundary.request.mockResolvedValue(settings('kubernetes', null));
  const { result } = await run('list');
  expect(boundary.request).toHaveBeenCalledWith(
    origin,
    account.key,
    `/v1/orgs/${org}/sandbox`,
    expect.anything(),
  );
  expect(result).toMatchObject({
    ok: true,
    data: { selection: { provider: 'kubernetes', secret: null } },
  });
  expect(result['next']).toContain('malm sandboxes use <provider>');
});

test('use sends the provider and its secret', async () => {
  boundary.request.mockResolvedValue(settings('e2b', 'e2b'));
  const { result } = await run('use', 'e2b', '--secret', 'e2b');
  expect(boundary.request).toHaveBeenCalledWith(
    origin,
    account.key,
    `/v1/orgs/${org}/sandbox`,
    expect.anything(),
    { method: 'PUT', json: { provider: 'e2b', secret: 'e2b' } },
  );
  expect(result).toMatchObject({
    ok: true,
    data: { selection: { provider: 'e2b', secret: 'e2b' } },
  });
  expect(result['next']).toContain('e2b');
});

test('use sends Kubernetes without a secret', async () => {
  boundary.request.mockResolvedValue(settings('kubernetes', null));
  const { result } = await run('use', 'kubernetes');
  expect(boundary.request).toHaveBeenCalledWith(
    origin,
    account.key,
    `/v1/orgs/${org}/sandbox`,
    expect.anything(),
    { method: 'PUT', json: { provider: 'kubernetes' } },
  );
  expect(result).toMatchObject({ ok: true, data: { selection: { provider: 'kubernetes' } } });
});

test('a --secret value that is not a secret name fails before the request', async () => {
  await expect(run('use', 'e2b', '--secret', 'E2B_API_KEY')).rejects.toMatchObject({
    code: 'SANDBOX_INPUT_INVALID',
  });
  expect(boundary.request).not.toHaveBeenCalled();
});
