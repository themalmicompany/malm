import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Client from './client.ts';
import type * as Presentation from '../presentation.ts';
import { createCli } from '../cli.ts';
import { profileEntryName } from './account.ts';

const boundary = vi.hoisted(() => ({
  identity: vi.fn<typeof Client.readIdentity>(),
  credential: vi.fn(),
  save: vi.fn(),
  builtIn: vi.fn(),
  refresh: vi.fn(),
  revoke: vi.fn(),
  print: vi.fn<typeof Presentation.printResult>(),
  submit: vi.fn(),
  saved: vi.fn(),
}));
vi.mock('./client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  readIdentity: boundary.identity,
}));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: boundary.credential,
  writeCredentialProfile: boundary.save,
  removeCredentialProfile: vi.fn(),
  assertCredentialStoreUsable: vi.fn(),
}));
vi.mock('./device-login.ts', () => ({
  builtInDeviceLogin: boundary.builtIn,
  refreshDeviceTokens: boundary.refresh,
  revokeDeviceTokens: boundary.revoke,
}));
vi.mock('./evals/submission/execute.ts', () => ({
  executeEvaluation: boundary.submit,
}));
vi.mock('./evals/saved/request.ts', () => ({
  requestSavedEvaluation: boundary.saved,
}));
vi.mock('../presentation.ts', async (original) => ({
  ...(await original<typeof Presentation>()),
  printResult: boundary.print,
  outputMode: (jsonRequested: boolean) => (jsonRequested ? 'json' : 'human'),
}));

const organization = {
  id: '20000000-0000-4000-8000-000000000001',
  name: 'Malm',
  status: 'active' as const,
};
const userIdentity = {
  actor: { kind: 'user' as const, id: 'user_fixture' },
  organization,
  email: 'duc@example.com',
  role: 'org:admin' as const,
};
const cases: Array<[Awaited<ReturnType<typeof Client.readIdentity>>, string]> = [
  [userIdentity, 'duc@example.com (org:admin)'],
  [{ actor: { kind: 'api-key' as const, id: 'key_fixture' }, organization }, 'API key key_fixture'],
  [
    {
      actor: { kind: 'user' as const, id: 'user_fixture' },
      organization,
      username: 'duc',
      role: 'org:member',
    },
    'duc (org:member)',
  ],
  [{ actor: { kind: 'user' as const, id: 'user_fixture' }, organization }, 'user_fixture'],
];

const run = async (argv: string[]) => {
  await createCli('/unused-package-root').parseAsync(argv, { from: 'user' });
  expect(boundary.print).toHaveBeenCalledOnce();
  return boundary.print.mock.calls[0];
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('MALM_API_KEY', 'fixture-only-key');
  vi.stubEnv('MALM_API_ORIGIN', 'https://api.malmhq.com');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each(cases)(
  'whoami names the signed-in credential above the organization',
  async (identity, line) => {
    boundary.identity.mockResolvedValue(identity);
    expect((await run(['whoami']))?.slice(1)).toStrictEqual([
      'human',
      {
        title: 'Account',
        fields: [
          ['Signed in as', line],
          ['Organization', 'Malm'],
        ],
        next: 'Run malm eval list to see this organization’s evaluations.',
      },
    ]);
    expect(boundary.identity.mock.calls).toStrictEqual([
      ['https://api.malmhq.com', 'fixture-only-key', undefined, true],
    ]);
  },
);

test('whoami with no origin and no local server record sends no request', async () => {
  vi.stubEnv('MALM_API_ORIGIN', undefined);
  const home = await mkdtemp(join(tmpdir(), 'malm-whoami-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('MALM_HOME', home);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(
    createCli('/unused-package-root').parseAsync(['whoami'], { from: 'user' }),
  ).rejects.toMatchObject({ code: 'ORIGIN_REQUIRED' });
  expect(fetch).not.toHaveBeenCalled();
  expect(boundary.identity).not.toHaveBeenCalled();
});

test('whoami --org ignores the case of the organization id', async () => {
  const identity = {
    ...userIdentity,
    organization: { ...organization, id: 'abcdef00-0000-4000-8000-00000000000f' },
  };
  boundary.identity.mockResolvedValue(identity);
  expect(
    (await run(['--org', identity.organization.id.toUpperCase(), 'whoami']))?.[0],
  ).toStrictEqual({
    profile: 'default',
    origin: 'https://api.malmhq.com',
    ...identity,
  });
});

test('whoami --json carries the same identity fields', async () => {
  boundary.identity.mockResolvedValue(userIdentity);
  expect((await run(['--json', 'whoami']))?.slice(0, 2)).toStrictEqual([
    { profile: 'default', origin: 'https://api.malmhq.com', ...userIdentity },
    'json',
  ]);
});

test('the login success message names the signed-in user', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  // Login takes the profile lock, which lives under MALM_HOME.
  const home = await mkdtemp(join(tmpdir(), 'malm-login-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('MALM_HOME', home);
  boundary.credential.mockResolvedValue({ status: 'missing' });
  boundary.builtIn.mockResolvedValue({
    access_token: 'fixture-token',
    refresh_token: 'fixture-refresh',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  });
  boundary.save.mockResolvedValue(undefined);
  boundary.identity.mockResolvedValue(userIdentity);
  expect((await run(['login']))?.slice(1)).toStrictEqual([
    'human',
    {
      title: 'Signed in to Malm',
      fields: [
        ['Signed in as', 'duc@example.com (org:admin)'],
        ['Organization', 'Malm'],
      ],
      next: 'Run malm eval setup --init in an evaluation project.',
    },
  ]);
  expect(boundary.identity.mock.calls).toStrictEqual([
    ['https://api.malmhq.com', 'oauth:fixture-token', expect.any(AbortSignal), true],
  ]);
});

test('login replaces a retired v2 profile with the built-in sign-in', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  const home = await mkdtemp(join(tmpdir(), 'malm-login-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('MALM_HOME', home);
  const origin = 'https://built-in.invalid';
  const profile = 'migration';
  const name = profileEntryName(origin, profile);
  const binding = { origin, organization_id: organization.id };
  const stored = new Map([
    [name, JSON.stringify({ schema_version: 2, ...binding, access_token: 'retired-fixture' })],
  ]);
  const issued = {
    access_token: 'fixture-token',
    refresh_token: 'fixture-refresh',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  };
  boundary.credential.mockImplementationOnce((entry: string) => ({
    status: 'available',
    value: stored.get(entry),
  }));
  boundary.save.mockImplementationOnce((entry: string, value: string) => {
    stored.set(entry, value);
  });
  boundary.builtIn.mockResolvedValueOnce(issued);
  boundary.identity.mockResolvedValueOnce(userIdentity);

  expect(
    (await run(['--json', '--api-origin', origin, '--profile', profile, 'login']))?.[0],
  ).toStrictEqual({ profile, origin, ...userIdentity });
  expect([...stored]).toStrictEqual([
    [name, JSON.stringify({ schema_version: 3, ...binding, ...issued })],
  ]);
  expect(boundary.credential).toHaveBeenCalledExactlyOnceWith(name);
  expect(boundary.save).toHaveBeenCalledOnce();
  expect(boundary.builtIn).toHaveBeenCalledExactlyOnceWith(
    origin,
    expect.any(Function),
    expect.any(AbortSignal),
  );
  expect(boundary.identity).toHaveBeenCalledExactlyOnceWith(
    origin,
    'oauth:fixture-token',
    expect.any(AbortSignal),
    true,
  );
  expect(boundary.refresh).not.toHaveBeenCalled();
  expect(boundary.revoke).not.toHaveBeenCalled();
});

// execute and grade cover both owners of the human `next` line; every saved action shares grade's loop.
test.each(['execute', 'grade'])(
  '%s prints the next command shell-quoted with the receipt to keep',
  async (action) => {
    const id = organization.id;
    const receipt = '/private/receipt with spaces.json';
    const next = ['malm', '--api-origin', 'https://staging.invalid', '--profile', 'staging'];
    const result = {
      execution: {
        execution_id: id,
        evaluation_id: id,
        status: 'queued',
        selected_trials: [],
        cancel_requested_at: null,
        work_request: { request_id: id, action: 'execute' },
      },
      receipt_path: receipt,
      next_action: { argv: next, cwd: process.cwd() },
    };
    boundary.submit.mockResolvedValue(result);
    boundary.saved.mockResolvedValue(result);
    const call = await run([
      '--api-origin',
      'https://staging.invalid',
      '--profile',
      'staging',
      ...(action === 'execute'
        ? ['eval', 'execute', '--evaluation', id]
        : ['execution', action, '--evaluation', id, '--execution', id]),
    ]);
    expect(call?.[2].next).toBe(`${next.join(' ')}. Keep receipt: '${receipt}'`);
  },
);
