import {
  accountOptionArguments,
  loadAccount,
  loginAccount,
  logoutAccount,
  profileEntryName,
  whoAmI,
} from './account.ts';
import { writeServerState } from '../server/state.ts';
import { expect, test, vi } from 'vitest';
import type * as Client from './client.ts';
import { boundary, id, identity, useAccountBoundary, userIdentity } from './account.fixture.ts';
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
test('without the record the local profile has no origin and reaches no server', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  await expect(loadAccount(localOptions)).rejects.toMatchObject({ code: 'ORIGIN_REQUIRED' });
  await expect(logoutAccount(localOptions)).rejects.toMatchObject({ code: 'ORIGIN_REQUIRED' });
  expect(boundary.credential).not.toHaveBeenCalled();
  expect(boundary.identity).not.toHaveBeenCalled();
});
