import { ApiHttpError } from './client.ts';
import { CliError, cliErrors } from '../errors.ts';
import { loginAccount, logoutAccount, saveAccount, whoAmI } from './account.ts';
import { expect, test, vi } from 'vitest';
import type * as Client from './client.ts';
import {
  boundary,
  builtInArgv,
  builtInOptions,
  builtInOrigin,
  builtInProfile,
  errorFields,
  id,
  identity,
  profileName,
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
test('login checks the credential store before the browser step', async () => {
  vi.stubEnv('MALM_API_KEY', undefined);
  boundary.probe.mockRejectedValue(cliErrors.credentialStoreUnavailable());
  await expect(loginAccount(builtInOptions, vi.fn())).rejects.toMatchObject({
    code: 'CREDENTIAL_STORE_UNAVAILABLE',
  });
  expect(boundary.builtIn).not.toHaveBeenCalled();
});
