import { createHash } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { accountIdentitySchema } from '@malm/contracts';
import { requestApiJson } from './client.ts';
import { CliError } from '../errors.ts';
import { accountGuidance, loadAccount, logoutAccount } from './account.ts';
import { expect, onTestFinished, test, vi } from 'vitest';
import type * as Client from './client.ts';
import {
  boundary,
  builtInOptions,
  builtInOrigin,
  builtInProfile,
  home,
  id,
  loopbackOptions,
  profileName,
  rotatedPair,
  storeLoopbackProfile,
  useAccountBoundary,
  userIdentity,
  withTokenServer,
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
