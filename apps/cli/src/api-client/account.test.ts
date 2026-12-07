import { beforeEach, afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'node:http';
import { accountIdentitySchema } from '@malm/contracts';
import type * as Client from './client.ts';
import { ApiHttpError, requestApiJson } from './client.ts';
import { CliError, cliErrors } from '../errors.ts';
import {
  accountGuidance,
  accountOptionArguments,
  loadAccount,
  loginAccount,
  logoutAccount,
  profileEntryName,
  saveAccount,
  whoAmI,
} from './account.ts';
import { removeServerFiles, writeServerState } from '../server/state.ts';
const boundary = vi.hoisted(() => ({
  identity: vi.fn<typeof Client.readIdentity>(),
  credential: vi.fn<(name: string) => Promise<unknown>>(),
  save: vi.fn<(name: string, value: string) => Promise<void>>(),
  probe: vi.fn<() => Promise<void>>(),
  remove: vi.fn<(name: string) => Promise<boolean>>(),
  builtIn: vi.fn(),
  refresh: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock('./client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  readIdentity: boundary.identity,
}));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: boundary.credential,
  writeCredentialProfile: boundary.save,
  removeCredentialProfile: boundary.remove,
  assertCredentialStoreUsable: boundary.probe,
}));
vi.mock('./device-login.ts', () => ({
  builtInDeviceLogin: boundary.builtIn,
  refreshDeviceTokens: boundary.refresh,
  revokeDeviceTokens: boundary.revoke,
}));
const id = '20000000-0000-4000-8000-000000000001';
const identity: Awaited<ReturnType<typeof Client.readIdentity>> = {
  actor: { kind: 'api-key', id: 'fixture' },
  organization: { id, name: 'Fixture', status: 'active' },
};
const userIdentity: Awaited<ReturnType<typeof Client.readIdentity>> = {
  actor: { kind: 'user', id: 'user_fixture' },
  email: 'found231b@example.test',
  role: 'org:member',
  organization: { id, name: 'Fixture', status: 'active' },
};
const builtInOrigin = 'https://built-in.invalid';
const builtInOptions = {
  apiOrigin: builtInOrigin,
  profile: 'built-in',
  org: id,
  allowLoopbackHttp: false,
};
const builtInProfile = (expiresInMs: number) => ({
  schema_version: 3,
  origin: builtInOrigin,
  organization_id: id,
  access_token: 'mcli_at_fixture',
  refresh_token: 'mcli_rt_fixture',
  access_expires_at: new Date(Date.now() + expiresInMs).toISOString(),
});
const rotatedPair = {
  access_token: 'mcli_at_rotated',
  refresh_token: 'mcli_rt_rotated',
  access_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
};
/** The credential-store entry name the CLI derives for the fixture origin and profile. */
const profileName = () =>
  `account:${createHash('sha256').update(builtInOrigin).digest('hex')}:${builtInOptions.profile}`;
let home: string;
beforeEach(async () => {
  vi.clearAllMocks();
  // Implementations set by one test must not carry into the next.
  for (const mock of [
    boundary.probe,
    boundary.save,
    boundary.remove,
    boundary.refresh,
    boundary.revoke,
  ]) {
    mock.mockReset();
  }
  vi.stubEnv('MALM_API_KEY', 'fixture-only-key');
  vi.stubEnv('MALM_API_ORIGIN', undefined);
  home = await mkdtemp(join(tmpdir(), 'malm-found231b-profile-'));
  vi.stubEnv('MALM_HOME', home);
  boundary.identity.mockResolvedValue(identity);
  boundary.builtIn.mockResolvedValue(undefined);
  boundary.credential.mockResolvedValue({ status: 'missing' });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});
test('environment and explicit origin follow one precedence rule; with neither and no record it fails', async () => {
  const options = { profile: 'default', allowLoopbackHttp: false };
  await expect(whoAmI(options)).rejects.toMatchObject({ code: 'ORIGIN_REQUIRED' });
  expect(boundary.identity).not.toHaveBeenCalled();
  vi.stubEnv('MALM_API_ORIGIN', 'https://local.invalid');
  const second = await whoAmI(options);
  const third = await whoAmI({ ...options, apiOrigin: 'https://explicit.invalid' });
  expect([second, third]).toStrictEqual(
    ['https://local.invalid', 'https://explicit.invalid'].map((origin) => ({
      profile: 'default',
      origin,
      ...identity,
    })),
  );
  await expect(whoAmI({ ...options, apiOrigin: '' })).rejects.toMatchObject({
    code: 'ORIGIN_INVALID',
  });
  expect(boundary.identity.mock.calls.map((call) => call[0])).toStrictEqual([
    'https://local.invalid',
    'https://explicit.invalid',
  ]);
});
test('a saved key from another origin is rejected before any API call', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.credential.mockResolvedValue({
    status: 'available',
    value: JSON.stringify({
      schema_version: 1,
      origin: 'https://another.invalid',
      organization_id: id,
      api_key: 'private-fixture-only',
    }),
  });
  await expect(
    loadAccount({
      apiOrigin: 'https://explicit.invalid',
      profile: 'ax-isolated-fixture-only',
      allowLoopbackHttp: false,
    }),
  ).rejects.toMatchObject({ code: 'ORIGIN_MISMATCH' });
  expect(boundary.identity).not.toHaveBeenCalled();
  expect(boundary.credential).toHaveBeenCalledOnce();
});

test('missing and invalid credentials explain administrator access without reading the network', async () => {
  const options = {
    apiOrigin: 'https://team.invalid',
    profile: 'team',
    org: id,
    allowLoopbackHttp: false,
  };
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.credential.mockResolvedValue({ status: 'unavailable' });
  const guidance = await accountGuidance(options);
  await expect(loadAccount(options)).rejects.toMatchObject({
    code: 'CREDENTIAL_UNAVAILABLE',
    hint: guidance.instructions,
    details: {
      required: 'organization_api_key',
      next_action: guidance.credential_action,
      verification_action: guidance.verification_action,
      agent_credential_env: 'MALM_API_KEY',
    },
  });
  vi.stubEnv('MALM_API_KEY', '');
  await expect(loadAccount(options)).rejects.toMatchObject({
    code: 'KEY_INVALID',
    hint: guidance.instructions,
  });
  expect(boundary.identity).not.toHaveBeenCalled();
});

test('a rejected --api-key-env key names the variable the user passed', async () => {
  const options = {
    apiOrigin: 'https://team.invalid',
    profile: 'team',
    allowLoopbackHttp: false,
  };
  const error = await saveAccount(options, 'not a key', 'TEAM_API_KEY').catch(
    (cause: unknown) => cause,
  );
  if (typeof error !== 'object' || error === null || !('hint' in error)) {
    throw new Error('Expected a CLI error with a hint.');
  }
  expect(error).toMatchObject({ code: 'KEY_INVALID' });
  expect(String(error.hint)).toContain('--api-key-env');
  expect(String(error.hint)).toContain('TEAM_API_KEY');
  expect(String(error.hint)).not.toContain('MALM_API_KEY');
  expect(boundary.identity).not.toHaveBeenCalled();
});

test('offline account continuations preserve resolved environment and explicit loopback options', async () => {
  vi.stubEnv('MALM_API_ORIGIN', 'https://environment.invalid');
  expect([
    await accountOptionArguments({ profile: 'team' }),
    await accountOptionArguments({
      apiOrigin: 'http://127.0.0.1:3100',
      profile: 'local',
      org: id,
      allowLoopbackHttp: true,
    }),
  ]).toStrictEqual([
    ['--api-origin', 'https://environment.invalid', '--profile', 'team'],
    [
      '--api-origin',
      'http://127.0.0.1:3100',
      '--profile',
      'local',
      '--org',
      id,
      '--allow-loopback-http',
    ],
  ]);
});

test('built-in login saves independent profiles and logout removes only the selected profile', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  vi.stubEnv('MALM_API_ORIGIN', 'https://api.malmhq.com');
  const profiles = new Map<string, string>();
  boundary.save.mockImplementation((name: string, value: string) =>
    Promise.resolve(void profiles.set(name, value)),
  );
  boundary.credential.mockImplementation((name: string) =>
    Promise.resolve({ status: 'available', value: profiles.get(name) }),
  );
  boundary.remove.mockImplementation((name: string) => Promise.resolve(profiles.delete(name)));
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  boundary.builtIn
    .mockResolvedValueOnce({
      access_token: 'first-token',
      refresh_token: 'first-refresh',
      access_expires_at: expiresAt,
    })
    .mockResolvedValueOnce({
      access_token: 'second-token',
      refresh_token: 'second-refresh',
      access_expires_at: expiresAt,
    });
  const other = '20000000-0000-4000-8000-000000000002';
  boundary.identity.mockImplementation((_origin, token) =>
    Promise.resolve({
      actor: { kind: 'user', id: 'user_fixture' },
      organization: {
        ...identity.organization,
        id: token === 'oauth:first-token' ? id : other,
      },
    }),
  );
  const first = { profile: 'first', org: id, allowLoopbackHttp: false };
  const second = { profile: 'second', org: other, allowLoopbackHttp: false };
  await loginAccount(first, vi.fn());
  await loginAccount(second, vi.fn());
  expect((await whoAmI(first)).organization.id).toBe(id);
  expect((await whoAmI(second)).organization.id).toBe(other);
  await expect(whoAmI({ ...first, org: other })).rejects.toMatchObject({
    code: 'ORGANIZATION_MISMATCH',
  });
  boundary.revoke.mockResolvedValue(true);
  expect(await logoutAccount(first)).toStrictEqual({
    profile: 'first',
    signed_out: true,
    server_revocation: 'revoked',
  });
  expect(boundary.revoke).toHaveBeenCalledExactlyOnceWith(
    'https://api.malmhq.com',
    'first-refresh',
  );
  expect((await whoAmI(second)).organization.id).toBe(other);
});

test('v1 and v3 saved profiles load', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  const profiles = [
    { schema_version: 1, origin: builtInOrigin, organization_id: id, api_key: 'malm_fixture_key' },
    builtInProfile(3_600_000),
  ];
  const keys: string[] = [];
  for (const [index, profile] of profiles.entries()) {
    boundary.credential.mockResolvedValue({
      status: 'available',
      value: JSON.stringify(profile),
    });
    keys.push((await loadAccount({ ...builtInOptions, profile: `profile-${String(index)}` })).key);
  }
  expect(keys).toStrictEqual(['malm_fixture_key', 'oauth:mcli_at_fixture']);
  expect(boundary.refresh).not.toHaveBeenCalled();
});

const errorFields = ({ code, message, hint, details }: CliError) => ({
  code,
  message,
  hint,
  details,
});
const builtInArgv = ['malm', '--api-origin', builtInOrigin, '--profile', 'built-in', '--org', id];

test.each(['not JSON', 'null', '{"schema_version":4}', '{"schema_version":"2"}'])(
  'a corrupt non-v2 profile is still invalid (%s)',
  async (value) => {
    vi.stubEnv('MALM_API_KEY', undefined);
    boundary.credential.mockResolvedValue({
      status: 'available',
      value,
    });
    await expect(loadAccount(builtInOptions)).rejects.toMatchObject({
      code: 'CREDENTIAL_INVALID',
    });
    expect(boundary.identity).not.toHaveBeenCalled();
    await expect(logoutAccount(builtInOptions)).rejects.toMatchObject({
      code: 'CREDENTIAL_INVALID',
    });
    expect(boundary.remove).not.toHaveBeenCalled();
    expect(boundary.revoke).not.toHaveBeenCalled();
  },
);

test('built-in login saves a v3 profile bound to the approved organization', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  const issued = {
    access_token: 'mcli_at_login',
    refresh_token: 'mcli_rt_login',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  };
  boundary.builtIn.mockResolvedValue(issued);
  boundary.identity.mockResolvedValue(userIdentity);
  await loginAccount(builtInOptions, vi.fn());
  expect(boundary.builtIn).toHaveBeenCalledWith(builtInOrigin, expect.any(Function), undefined);
  expect(boundary.save).toHaveBeenCalledWith(
    expect.any(String),
    JSON.stringify({ schema_version: 3, origin: builtInOrigin, organization_id: id, ...issued }),
  );
});

test('a server without built-in login fails before verifying an identity', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.builtIn.mockResolvedValue(undefined);
  expect(await loginAccount(builtInOptions, vi.fn()).catch(errorFields)).toStrictEqual({
    code: 'DEVICE_LOGIN_UNAVAILABLE',
    message: 'This API does not offer built-in browser login.',
    hint: 'Update the server to a version with built-in login, or use an organization API key with MALM_API_KEY or malm login --api-key-env MALM_API_KEY.',
    details: {
      next_action: {
        argv: [...builtInArgv, 'login', '--api-key-env', 'MALM_API_KEY'],
        cwd: process.cwd(),
      },
    },
  });
  expect(boundary.identity).not.toHaveBeenCalled();
  expect(boundary.save).not.toHaveBeenCalled();
  expect(boundary.revoke).not.toHaveBeenCalled();
});

test('a built-in login for another organization is refused before it saves', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  const other = '20000000-0000-4000-8000-000000000002';
  boundary.builtIn.mockResolvedValue({
    access_token: 'mcli_at_login',
    refresh_token: 'mcli_rt_login',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  });
  boundary.identity.mockResolvedValue({
    ...userIdentity,
    organization: { ...userIdentity.organization, id: other },
  });
  await expect(loginAccount(builtInOptions, vi.fn())).rejects.toMatchObject({
    code: 'ORGANIZATION_MISMATCH',
  });
  expect(boundary.save).not.toHaveBeenCalled();
  expect(boundary.revoke).toHaveBeenCalledExactlyOnceWith(builtInOrigin, 'mcli_rt_login');
});

test('an expiring built-in profile refreshes once and saves the new pair', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  let stored = JSON.stringify(builtInProfile(-1_000));
  boundary.credential.mockImplementation(() =>
    Promise.resolve({ status: 'available', value: stored }),
  );
  boundary.save.mockImplementation((_name: string, value: string) => {
    stored = value;
    return Promise.resolve();
  });
  boundary.refresh.mockResolvedValue(rotatedPair);
  boundary.identity.mockResolvedValue(userIdentity);
  const loaded = await loadAccount(builtInOptions);
  expect(loaded.key).toBe('oauth:mcli_at_rotated');
  expect(boundary.refresh).toHaveBeenCalledExactlyOnceWith(builtInOrigin, 'mcli_rt_fixture');
  expect(JSON.parse(stored)).toStrictEqual({
    schema_version: 3,
    origin: builtInOrigin,
    organization_id: id,
    ...rotatedPair,
  });
});

/**
 * A loopback API that accepts only unspent CLI access tokens, answering 401
 * ORG_CLI_TOKEN_INVALID like the server does once a token's hour is over.
 */
const withTokenServer = async (
  spent: Set<string>,
  work: (origin: string, seen: string[]) => Promise<void>,
) => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    const token = (request.headers.authorization ?? '').replace(/^Bearer /u, '');
    seen.push(`${request.url ?? ''} ${token}`);
    response.setHeader('Content-Type', 'application/json');
    if (spent.has(token)) {
      response.writeHead(401);
      response.end(
        JSON.stringify({
          error: {
            code: 'ORG_CLI_TOKEN_INVALID',
            message: 'Invalid CLI login token.',
            retryable: false,
            request_id: 'fixture-request',
            hint: 'Sign in again.',
          },
        }),
      );
      return;
    }
    response.writeHead(200);
    response.end(JSON.stringify(userIdentity));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    expect.assert(address && typeof address !== 'string');
    await work(`http://127.0.0.1:${String(address.port)}`, seen);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
};
/** Serve the stored v3 profile for `origin` and keep whatever the CLI saves. */
const storeLoopbackProfile = (origin: string, accessToken = 'mcli_at_fixture') => {
  let stored = JSON.stringify({
    ...builtInProfile(3_600_000),
    origin,
    access_token: accessToken,
  });
  boundary.credential.mockImplementation(() =>
    Promise.resolve({ status: 'available', value: stored }),
  );
  boundary.save.mockImplementation((_name: string, value: string) => {
    stored = value;
    return Promise.resolve();
  });
  return (): unknown => JSON.parse(stored);
};
const loopbackOptions = (origin: string) => ({
  ...builtInOptions,
  apiOrigin: origin,
  allowLoopbackHttp: true,
});

test('a 401 ORG_CLI_TOKEN_INVALID on the identity check refreshes once and retries it', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  vi.stubEnv('MALM_TRACEPARENT', undefined);
  const actual = await vi.importActual<typeof Client>('./client.ts');
  boundary.identity.mockImplementation(actual.readIdentity);
  boundary.refresh.mockResolvedValue(rotatedPair);
  await withTokenServer(new Set(['mcli_at_fixture']), async (origin, seen) => {
    storeLoopbackProfile(origin);
    const loaded = await loadAccount(loopbackOptions(origin));
    expect(loaded.identity).toStrictEqual(userIdentity);
    expect(boundary.refresh).toHaveBeenCalledExactlyOnceWith(origin, 'mcli_rt_fixture');
    expect(seen).toStrictEqual(['/v1/me mcli_at_fixture', '/v1/me mcli_at_rotated']);
  });
});

test('a watch that outlives its access token refreshes once and keeps polling', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  vi.stubEnv('MALM_TRACEPARENT', undefined);
  boundary.identity.mockResolvedValue(userIdentity);
  boundary.refresh.mockResolvedValue(rotatedPair);
  const spent = new Set<string>();
  await withTokenServer(spent, async (origin, seen) => {
    // A token of its own: refreshed keys are remembered for the life of the process.
    const saved = storeLoopbackProfile(origin, 'mcli_at_watch');
    const account = await loadAccount(loopbackOptions(origin));
    const poll = () => requestApiJson(account.origin, account.key, '/v1/me', accountIdentitySchema);
    expect(await poll()).toStrictEqual(userIdentity);
    // The hour passes mid-watch: the server now refuses the first access token.
    spent.add('mcli_at_watch');
    expect(await poll()).toStrictEqual(userIdentity);
    expect(await poll()).toStrictEqual(userIdentity);
    expect(boundary.refresh).toHaveBeenCalledExactlyOnceWith(origin, 'mcli_rt_fixture');
    expect(seen).toStrictEqual([
      '/v1/me mcli_at_watch',
      '/v1/me mcli_at_watch',
      '/v1/me mcli_at_rotated',
      '/v1/me mcli_at_rotated',
    ]);
    expect(saved()).toStrictEqual({
      schema_version: 3,
      origin,
      organization_id: id,
      ...rotatedPair,
    });
  });
});

test('parallel requests on a spent token share one refresh even when the save fails', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  vi.stubEnv('MALM_TRACEPARENT', undefined);
  boundary.identity.mockResolvedValue(userIdentity);
  boundary.refresh.mockResolvedValue(rotatedPair);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  onTestFinished(() => {
    stderr.mockRestore();
  });
  const spent = new Set(['mcli_at_parallel']);
  await withTokenServer(spent, async (origin, seen) => {
    storeLoopbackProfile(origin, 'mcli_at_parallel');
    boundary.save.mockRejectedValue(new Error('keychain unavailable'));
    const account = await loadAccount(loopbackOptions(origin));
    const poll = () => requestApiJson(account.origin, account.key, '/v1/me', accountIdentitySchema);
    expect(await Promise.all([poll(), poll(), poll()])).toStrictEqual([
      userIdentity,
      userIdentity,
      userIdentity,
    ]);
    expect(boundary.refresh).toHaveBeenCalledExactlyOnceWith(origin, 'mcli_rt_fixture');
    expect(seen.filter((line) => line.endsWith('mcli_at_rotated'))).toHaveLength(3);
    expect(stderr).toHaveBeenCalledWith(
      'Malm could not save the refreshed sign-in. Run malm login before your next command.\n',
    );
  });
});

test('a sign-in replaced by another organization mid-command is refused, not followed', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  vi.stubEnv('MALM_TRACEPARENT', undefined);
  boundary.identity.mockResolvedValue(userIdentity);
  const spent = new Set<string>();
  await withTokenServer(spent, async (origin, seen) => {
    storeLoopbackProfile(origin, 'mcli_at_org_a');
    const account = await loadAccount(loopbackOptions(origin));
    // Another terminal signs in to organization B, which ends A's family.
    boundary.credential.mockResolvedValue({
      status: 'available',
      value: JSON.stringify({
        ...builtInProfile(3_600_000),
        origin,
        organization_id: '20000000-0000-4000-8000-000000000002',
        access_token: 'mcli_at_org_b',
      }),
    });
    spent.add('mcli_at_org_a');
    const error = await requestApiJson(
      account.origin,
      account.key,
      '/v1/me',
      accountIdentitySchema,
    ).catch((value: unknown) => value);
    expect(error).toMatchObject({ code: 'CREDENTIAL_CHANGED' });
    expect(boundary.refresh).not.toHaveBeenCalled();
    expect(seen).toStrictEqual(['/v1/me mcli_at_org_a']);
  });
});

test('a refused rotation is reported once with the sign-in-again hint and is not retried', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  const stored = JSON.stringify(builtInProfile(-1_000));
  boundary.credential.mockResolvedValue({ status: 'available', value: stored });
  boundary.refresh.mockRejectedValue(
    new CliError({
      code: 'LOGIN_REFRESH_REJECTED',
      message: 'The saved sign-in can no longer be refreshed.',
      hint: 'Run malm login again.',
    }),
  );
  await expect(loadAccount(builtInOptions)).rejects.toMatchObject({
    code: 'LOGIN_REFRESH_REJECTED',
    hint: 'Run malm login again.',
  });
  expect(boundary.refresh).toHaveBeenCalledOnce();
  expect(boundary.identity).not.toHaveBeenCalled();
  expect(boundary.save).not.toHaveBeenCalled();
});

test('two concurrent loaders spend one refresh token under the profile lock', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  let stored = JSON.stringify(builtInProfile(-1_000));
  boundary.credential.mockImplementation(() =>
    Promise.resolve({ status: 'available', value: stored }),
  );
  boundary.save.mockImplementation((_name: string, value: string) => {
    stored = value;
    return Promise.resolve();
  });
  boundary.refresh.mockImplementation(async () => {
    await sleep(50);
    return rotatedPair;
  });
  boundary.identity.mockResolvedValue(userIdentity);
  const loaded = await Promise.all([loadAccount(builtInOptions), loadAccount(builtInOptions)]);
  expect(loaded.map((account) => account.key)).toStrictEqual([
    'oauth:mcli_at_rotated',
    'oauth:mcli_at_rotated',
  ]);
  expect(boundary.refresh).toHaveBeenCalledOnce();
  expect(await readdir(join(home, 'credentials'))).toStrictEqual([]);
});

test('a lock left by a stopped process does not block the refresh', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  let stored = JSON.stringify(builtInProfile(-1_000));
  boundary.credential.mockImplementation(() =>
    Promise.resolve({ status: 'available', value: stored }),
  );
  boundary.save.mockImplementation((_name: string, value: string) => {
    stored = value;
    return Promise.resolve();
  });
  boundary.refresh.mockResolvedValue(rotatedPair);
  boundary.identity.mockResolvedValue(userIdentity);
  // Above any platform pid_max, so the recorded holder is unambiguously gone.
  const path = join(
    home,
    'credentials',
    `${createHash('sha256').update(profileName()).digest('hex')}.refresh.lock`,
  );
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({ pid: 2 ** 30, created_at: new Date().toISOString(), token: 'stopped' }),
  );
  const loaded = await loadAccount(builtInOptions);
  expect(loaded.key).toBe('oauth:mcli_at_rotated');
  expect(boundary.refresh).toHaveBeenCalledOnce();
  expect(await readdir(dirname(path))).toStrictEqual([]);
});

test('a lock held past its age limit by a reused pid does not block the refresh', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  let stored = JSON.stringify(builtInProfile(-1_000));
  boundary.credential.mockImplementation(() =>
    Promise.resolve({ status: 'available', value: stored }),
  );
  boundary.save.mockImplementation((_name: string, value: string) => {
    stored = value;
    return Promise.resolve();
  });
  boundary.refresh.mockResolvedValue(rotatedPair);
  boundary.identity.mockResolvedValue(userIdentity);
  const path = join(
    home,
    'credentials',
    `${createHash('sha256').update(profileName()).digest('hex')}.refresh.lock`,
  );
  await mkdir(dirname(path), { recursive: true });
  // This process is alive, as an unrelated process reusing the holder's pid would be.
  await writeFile(
    path,
    JSON.stringify({
      pid: process.pid,
      created_at: new Date(Date.now() - 600_000).toISOString(),
      token: 'reused-pid',
    }),
  );
  const loaded = await loadAccount(builtInOptions);
  expect(loaded.key).toBe('oauth:mcli_at_rotated');
  expect(boundary.refresh).toHaveBeenCalledOnce();
  expect(await readdir(dirname(path))).toStrictEqual([]);
});

test('signing in again ends the replaced built-in family', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.credential.mockResolvedValue({
    status: 'available',
    value: JSON.stringify(builtInProfile(3_600_000)),
  });
  boundary.builtIn.mockResolvedValue({
    access_token: 'mcli_at_login',
    refresh_token: 'mcli_rt_login',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  });
  boundary.identity.mockResolvedValue(userIdentity);
  boundary.revoke.mockResolvedValue(true);
  await loginAccount(builtInOptions, vi.fn());
  expect(boundary.revoke.mock.calls).toStrictEqual([[builtInOrigin, 'mcli_rt_fixture']]);
});

test('a failed built-in login leaves the saved profile intact', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  const stored = JSON.stringify(builtInProfile(3_600_000));
  boundary.credential.mockResolvedValue({ status: 'available', value: stored });
  boundary.builtIn.mockRejectedValue(
    new CliError({
      code: 'LOGIN_CANCELLED',
      message: 'Login was cancelled.',
      hint: 'Run malm login again when you are ready.',
      exitCode: 130,
    }),
  );
  await expect(loginAccount(builtInOptions, vi.fn(), AbortSignal.abort())).rejects.toMatchObject({
    code: 'LOGIN_CANCELLED',
    exitCode: 130,
  });
  expect(boundary.save).not.toHaveBeenCalled();
});

test('a failed whoami after the exchange ends the issued family', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.credential.mockResolvedValue({
    status: 'available',
    value: JSON.stringify(builtInProfile(3_600_000)),
  });
  boundary.builtIn.mockResolvedValue({
    access_token: 'mcli_at_login',
    refresh_token: 'mcli_rt_login',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  });
  boundary.identity.mockRejectedValue(
    new ApiHttpError(500, undefined, {
      code: 'API_RESPONSE_REJECTED',
      message: 'The API failed.',
      retryable: true,
      request_id: 'fixture-request',
      hint: 'Retry the command.',
    }),
  );
  await expect(loginAccount(builtInOptions, vi.fn())).rejects.toMatchObject({
    code: 'API_RESPONSE_REJECTED',
  });
  expect(boundary.save).not.toHaveBeenCalled();
  expect(boundary.revoke).toHaveBeenCalledExactlyOnceWith(builtInOrigin, 'mcli_rt_login');
});

test('logout removes a stored API key without a server call and a second logout reports signed out already', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  const profiles = new Map<string, string>([
    [
      profileName(),
      JSON.stringify({
        schema_version: 1,
        origin: builtInOrigin,
        organization_id: id,
        api_key: 'malm_fixture_key',
      }),
    ],
  ]);
  boundary.credential.mockImplementation((name: string) =>
    Promise.resolve({ status: 'available', value: profiles.get(name) }),
  );
  boundary.remove.mockImplementation((name: string) => Promise.resolve(profiles.delete(name)));
  expect(await logoutAccount(builtInOptions)).toStrictEqual({
    profile: 'built-in',
    signed_out: true,
  });
  expect(profiles.size).toBe(0);
  expect(boundary.revoke).not.toHaveBeenCalled();
  await expect(whoAmI(builtInOptions)).rejects.toMatchObject({ code: 'CREDENTIAL_UNAVAILABLE' });
  expect(await logoutAccount(builtInOptions)).toStrictEqual({
    profile: 'built-in',
    signed_out: false,
  });
});

test('logout revokes the built-in family before removing the profile', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.credential.mockResolvedValue({
    status: 'available',
    value: JSON.stringify(builtInProfile(3_600_000)),
  });
  boundary.remove.mockResolvedValue(true);
  boundary.revoke.mockResolvedValue(true);
  expect(await logoutAccount(builtInOptions)).toStrictEqual({
    profile: 'built-in',
    signed_out: true,
    server_revocation: 'revoked',
  });
  expect(boundary.revoke).toHaveBeenCalledWith(builtInOrigin, 'mcli_rt_fixture');
  expect(boundary.remove).toHaveBeenCalledOnce();
});

test('logout removes the profile and reports an unreachable server', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.credential.mockResolvedValue({
    status: 'available',
    value: JSON.stringify(builtInProfile(3_600_000)),
  });
  boundary.remove.mockResolvedValue(true);
  boundary.revoke.mockResolvedValue(false);
  expect(await logoutAccount(builtInOptions)).toStrictEqual({
    profile: 'built-in',
    signed_out: true,
    server_revocation: 'unconfirmed',
  });
  expect(boundary.remove).toHaveBeenCalledOnce();
});

test('retrying logout removes the profile after a successful revoke and failed local delete', async () => {
  const failure = new Error('fixture local delete failed');
  boundary.credential.mockResolvedValue({
    status: 'available',
    value: JSON.stringify(builtInProfile(3_600_000)),
  });
  boundary.revoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  boundary.remove.mockRejectedValueOnce(failure).mockResolvedValueOnce(true);

  await expect(logoutAccount(builtInOptions)).rejects.toBe(failure);
  expect(boundary.revoke).toHaveBeenCalledExactlyOnceWith(builtInOrigin, 'mcli_rt_fixture');
  expect(await logoutAccount(builtInOptions)).toStrictEqual({
    profile: 'built-in',
    signed_out: true,
    server_revocation: 'unconfirmed',
  });
  expect(boundary.remove.mock.calls).toStrictEqual([[profileName()], [profileName()]]);
});

/** The origin `malm server up` publishes and records for the `local` profile. */
const localOrigin = 'http://127.0.0.1:3100';
/** Write the `local` profile's server record under the test's temporary MALM_HOME. */
const writeLocalServerRecord = async (): Promise<void> => {
  await writeServerState({
    schema_version: 2,
    runtime: 'k3d',
    cluster: 'malm',
    registry: 'malm-registry',
    registry_created: true,
    status: 'ready',
    port: 3100,
    origin: localOrigin,
    profile: 'local',
  });
};
const localOptions = { profile: 'local', allowLoopbackHttp: false };

test('built-in login binds the local profile to the recorded server origin', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.save.mockResolvedValue(undefined);
  boundary.identity.mockResolvedValue(userIdentity);
  const issued = {
    access_token: 'mcli_at_local',
    refresh_token: 'mcli_rt_local',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  };
  boundary.builtIn.mockResolvedValue(issued);
  await writeLocalServerRecord();
  expect(await loginAccount(localOptions, vi.fn())).toStrictEqual({
    profile: 'local',
    origin: localOrigin,
    ...userIdentity,
  });
  expect(boundary.builtIn).toHaveBeenCalledExactlyOnceWith(
    localOrigin,
    expect.any(Function),
    undefined,
  );
  expect(boundary.identity).toHaveBeenCalledExactlyOnceWith(
    localOrigin,
    'oauth:mcli_at_local',
    undefined,
    true,
  );
  expect(boundary.save).toHaveBeenCalledExactlyOnceWith(
    profileEntryName(localOrigin, 'local'),
    expect.any(String),
  );
  expect(JSON.parse(boundary.save.mock.calls[0]?.[1] ?? '')).toStrictEqual({
    schema_version: 3,
    origin: localOrigin,
    organization_id: id,
    ...issued,
  });
});

test('a plain login reuses the recorded local server profile', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.save.mockResolvedValue(undefined);
  boundary.identity.mockResolvedValue(userIdentity);
  const issued = {
    access_token: 'mcli_at_plain',
    refresh_token: 'mcli_rt_plain',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  };
  boundary.builtIn.mockResolvedValue(issued);
  await writeLocalServerRecord();
  expect(
    await loginAccount({ profile: 'default', allowLoopbackHttp: false }, vi.fn()),
  ).toStrictEqual({ profile: 'local', origin: localOrigin, ...userIdentity });
  expect(boundary.builtIn).toHaveBeenCalledExactlyOnceWith(
    localOrigin,
    expect.any(Function),
    undefined,
  );
  expect(boundary.save).toHaveBeenCalledExactlyOnceWith(
    profileEntryName(localOrigin, 'local'),
    expect.any(String),
  );
});

test('an explicit profile keeps its own entry on the local origin', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.save.mockResolvedValue(undefined);
  boundary.identity.mockResolvedValue(userIdentity);
  const issued = {
    access_token: 'mcli_at_team',
    refresh_token: 'mcli_rt_team',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  };
  boundary.builtIn.mockResolvedValue(issued);
  await writeLocalServerRecord();
  expect(await loginAccount({ profile: 'team', allowLoopbackHttp: false }, vi.fn())).toStrictEqual({
    profile: 'team',
    origin: localOrigin,
    ...userIdentity,
  });
  expect(boundary.save).toHaveBeenCalledExactlyOnceWith(
    profileEntryName(localOrigin, 'team'),
    expect.any(String),
  );
});

test('a later local-profile command refreshes and rewrites the recorded origin entry', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.identity.mockResolvedValue(userIdentity);
  boundary.refresh.mockResolvedValue(rotatedPair);
  let stored = JSON.stringify({ ...builtInProfile(-1_000), origin: localOrigin });
  boundary.credential.mockImplementation(() =>
    Promise.resolve({ status: 'available', value: stored }),
  );
  boundary.save.mockImplementation((_name: string, value: string) => {
    stored = value;
    return Promise.resolve();
  });
  await writeLocalServerRecord();
  const loaded = await loadAccount(localOptions);
  expect(loaded.key).toBe('oauth:mcli_at_rotated');
  expect(loaded.origin).toBe(localOrigin);
  expect(boundary.credential.mock.calls.map(([name]) => name)).toStrictEqual([
    profileEntryName(localOrigin, 'local'),
    profileEntryName(localOrigin, 'local'),
  ]);
  expect(boundary.refresh).toHaveBeenCalledExactlyOnceWith(localOrigin, 'mcli_rt_fixture');
  expect(boundary.save).toHaveBeenCalledOnce();
  expect(boundary.save.mock.calls[0]?.[0]).toBe(profileEntryName(localOrigin, 'local'));
  expect(JSON.parse(stored)).toStrictEqual({
    schema_version: 3,
    origin: localOrigin,
    organization_id: id,
    ...rotatedPair,
  });
  expect(boundary.identity).toHaveBeenCalledExactlyOnceWith(
    localOrigin,
    'oauth:mcli_at_rotated',
    undefined,
    false,
  );
});

test('logout on the local profile revokes and removes the recorded origin entry', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.credential.mockResolvedValue({
    status: 'available',
    value: JSON.stringify({ ...builtInProfile(3_600_000), origin: localOrigin }),
  });
  boundary.remove.mockResolvedValue(true);
  boundary.revoke.mockResolvedValue(true);
  await writeLocalServerRecord();
  expect(await logoutAccount(localOptions)).toStrictEqual({
    profile: 'local',
    signed_out: true,
    server_revocation: 'revoked',
  });
  expect(boundary.credential).toHaveBeenCalledExactlyOnceWith(
    profileEntryName(localOrigin, 'local'),
  );
  expect(boundary.revoke).toHaveBeenCalledExactlyOnceWith(localOrigin, 'mcli_rt_fixture');
  expect(boundary.remove).toHaveBeenCalledExactlyOnceWith(profileEntryName(localOrigin, 'local'));
});

test('login checks the credential store before the browser step', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.probe.mockRejectedValue(cliErrors.credentialStoreUnavailable());
  await expect(loginAccount(builtInOptions, vi.fn())).rejects.toMatchObject({
    code: 'CREDENTIAL_STORE_UNAVAILABLE',
  });
  expect(boundary.builtIn).not.toHaveBeenCalled();
});

test('MALM_API_ORIGIN may name a loopback http origin; --api-origin still needs the flag', async () => {
  vi.stubEnv('MALM_API_ORIGIN', 'http://127.0.0.1:3100');
  await expect(
    accountOptionArguments({ profile: 'default', allowLoopbackHttp: false }),
  ).resolves.toContain('http://127.0.0.1:3100');
  vi.stubEnv('MALM_API_ORIGIN', undefined);
  await expect(
    accountOptionArguments({
      apiOrigin: 'http://127.0.0.1:3100',
      profile: 'default',
      allowLoopbackHttp: false,
    }),
  ).rejects.toMatchObject({ code: 'ORIGIN_INVALID' });
  vi.stubEnv('MALM_API_ORIGIN', 'http://example.com');
  await expect(
    accountOptionArguments({ profile: 'default', allowLoopbackHttp: false }),
  ).rejects.toMatchObject({ code: 'ORIGIN_INVALID' });
});

test('MALM_API_ORIGIN wins over a recorded local server origin', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  const origin = 'https://environment.invalid';
  boundary.save.mockResolvedValue(undefined);
  boundary.identity.mockResolvedValue(userIdentity);
  const issued = {
    access_token: 'mcli_at_environment',
    refresh_token: 'mcli_rt_environment',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  };
  boundary.builtIn.mockResolvedValue(issued);
  await writeLocalServerRecord();
  vi.stubEnv('MALM_API_ORIGIN', origin);
  expect(await loginAccount(localOptions, vi.fn())).toStrictEqual({
    profile: 'local',
    origin,
    ...userIdentity,
  });
  expect(boundary.builtIn).toHaveBeenCalledExactlyOnceWith(origin, expect.any(Function), undefined);
  expect(boundary.save).toHaveBeenCalledExactlyOnceWith(
    profileEntryName(origin, 'local'),
    expect.any(String),
  );
  expect(JSON.parse(boundary.save.mock.calls[0]?.[1] ?? '')).toStrictEqual({
    schema_version: 3,
    origin,
    organization_id: id,
    ...issued,
  });
});

test('without the record the local profile has no origin and cannot reach its loopback sign-in', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  const profiles = new Map<string, string>();
  boundary.credential.mockImplementation((name: string) =>
    Promise.resolve(
      profiles.has(name)
        ? { status: 'available', value: profiles.get(name) }
        : { status: 'missing' },
    ),
  );
  boundary.save.mockImplementation((name: string, value: string) =>
    Promise.resolve(void profiles.set(name, value)),
  );
  boundary.remove.mockImplementation((name: string) => Promise.resolve(profiles.delete(name)));
  boundary.identity.mockResolvedValue(userIdentity);
  boundary.builtIn.mockResolvedValue({
    access_token: 'mcli_at_local',
    refresh_token: 'mcli_rt_local',
    access_expires_at: '2026-12-01T00:00:00.000Z',
  });
  await writeLocalServerRecord();
  await loginAccount(localOptions, vi.fn());
  expect([...profiles.keys()]).toStrictEqual([profileEntryName(localOrigin, 'local')]);
  // `server down` removes the record; the sign-in stays bound to the loopback origin.
  await removeServerFiles();
  await expect(loadAccount(localOptions)).rejects.toMatchObject({ code: 'ORIGIN_REQUIRED' });
  await expect(logoutAccount(localOptions)).rejects.toMatchObject({ code: 'ORIGIN_REQUIRED' });
  expect(boundary.credential.mock.calls.map(([name]) => name)).toStrictEqual([
    profileEntryName(localOrigin, 'local'),
  ]);
  // Only the login verified an identity; the failed lookups never reached the network.
  expect(boundary.identity).toHaveBeenCalledExactlyOnceWith(
    localOrigin,
    'oauth:mcli_at_local',
    undefined,
    true,
  );
  expect(boundary.refresh).not.toHaveBeenCalled();
  expect(boundary.revoke).not.toHaveBeenCalled();
  expect(boundary.remove).not.toHaveBeenCalled();
});
