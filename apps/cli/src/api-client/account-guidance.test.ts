import {
  accountOptionArguments,
  loadAccount,
  loginAccount,
  logoutAccount,
  profileEntryName,
  whoAmI,
} from './account.ts';
import { removeServerFiles, writeServerState } from '../server/state.ts';
import { expect, test, vi } from 'vitest';
import type * as Client from './client.ts';
import {
  boundary,
  builtInProfile,
  id,
  identity,
  rotatedPair,
  useAccountBoundary,
  userIdentity,
} from './account.fixture.ts';
vi.mock('./client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  readIdentity: (await import('./account.fixture.ts')).boundary.identity,
}));
vi.mock('../credentials/credentials.ts', async () => {
  const { boundary } = await import('./account.fixture.ts');
  return {
    readCredentialProfile: boundary.credential,
    writeCredentialProfile: boundary.save,
    removeCredentialProfile: boundary.remove,
    assertCredentialStoreUsable: boundary.probe,
  };
});
vi.mock('./device-login.ts', async () => {
  const { boundary } = await import('./account.fixture.ts');
  return {
    builtInDeviceLogin: boundary.builtIn,
    refreshDeviceTokens: boundary.refresh,
    revokeDeviceTokens: boundary.revoke,
  };
});
useAccountBoundary();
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
