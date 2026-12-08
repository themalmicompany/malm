import type { AccountIdentity } from '@malm/contracts';
import { apiKeySchema } from './account.schema.ts';
import { CliError } from '../errors.ts';
import { apiClientError, readIdentity } from './client.ts';
import { builtInDeviceLogin, revokeDeviceTokens } from './device-login.ts';
import {
  accountGuidance,
  credentialError,
  originProfile,
  selectedOrigin,
  selectedOriginForKey,
  type AccountOptions,
} from './account-guidance.ts';
import {
  assertOrganization,
  profileEntryName,
  parseAccount,
  type SavedAccount,
} from './saved-account.ts';

export const saveAccount = async (
  options: AccountOptions,
  key: string,
  agentCredentialEnv = 'MALM_API_KEY',
) => {
  const origin = await selectedOriginForKey(options, agentCredentialEnv);
  if (!apiKeySchema.safeParse(key).success || key.startsWith('oauth:')) {
    throw await credentialError(options, {
      code: 'KEY_INVALID',
      message: 'The organization API key is missing or invalid.',
      agentCredentialEnv,
    });
  }
  const identity = await readIdentity(origin, key);
  if (identity.actor.kind !== 'api-key') {
    throw apiClientError('KEY_INVALID', 'Save an organization API key or use malm login.');
  }
  assertOrganization(options.org, identity.organization.id);
  const { writeCredentialProfile } = await import('../credentials/credentials.ts');
  const profile = await originProfile(origin, options.profile);
  await writeCredentialProfile(
    profileEntryName(origin, profile),
    JSON.stringify({
      schema_version: 1,
      origin,
      organization_id: identity.organization.id,
      api_key: key,
    }),
  );
  return { profile, origin, ...identity };
};

const STILL_WAITING_MILLISECONDS = 30_000;

/** Narrates the wait on stderr, tty or not, so stdout stays one JSON result. */
const deviceLoginWithNotices = async (
  origin: string,
  showCode: (url: string, code: string) => void,
  signal?: AbortSignal,
) => {
  let reminder: NodeJS.Timeout | undefined;
  try {
    const device = await builtInDeviceLogin(
      origin,
      (url, code) => {
        showCode(url, code);
        process.stderr.write('Waiting for approval in the browser.\n');
        reminder = setInterval(() => {
          process.stderr.write('Still waiting for approval.\n');
        }, STILL_WAITING_MILLISECONDS);
      },
      signal,
    );
    if (device !== undefined) {
      process.stderr.write('Approval received. Saving your sign-in.\n');
    }
    return device;
  } finally {
    clearInterval(reminder);
  }
};

export type DeviceLogin = {
  origin: string;
  device: NonNullable<Awaited<ReturnType<typeof builtInDeviceLogin>>>;
};

/** Verifies a device-grant pair, saves it as the profile's sign-in and ends the sign-in it replaces. */
export const saveDeviceLogin = async (
  options: AccountOptions,
  { origin, device }: DeviceLogin,
  signal?: AbortSignal,
) => {
  const profile = await originProfile(origin, options.profile);
  const name = profileEntryName(origin, profile);
  let replaced: SavedAccount | undefined;
  let identity: AccountIdentity;
  try {
    const accessToken = device.access_token;
    const verified = await readIdentity(origin, `oauth:${accessToken}`, signal, true);
    if (verified.actor.kind !== 'user') {
      throw apiClientError('OAUTH_IDENTITY_INVALID', 'The API did not verify a signed-in user.');
    }
    identity = verified;
    assertOrganization(options.org, identity.organization.id);
    const { readCredentialProfile, writeCredentialProfile } =
      await import('../credentials/credentials.ts');
    const { withCredentialProfileLock } = await import('../credentials/lock.ts');
    // Under the lock, so a refresh in another process cannot write the old family back.
    replaced = await withCredentialProfileLock(name, async () => {
      const previous = await readCredentialProfile(name);
      await writeCredentialProfile(
        name,
        JSON.stringify({
          schema_version: 3,
          origin,
          organization_id: identity.organization.id,
          access_token: accessToken,
          refresh_token: device.refresh_token,
          access_expires_at: device.access_expires_at,
        }),
      );
      if (previous.status !== 'available' || typeof previous.value !== 'string') {
        return undefined;
      }
      try {
        return await parseAccount(options, previous.value);
      } catch {
        return undefined;
      }
    });
  } catch (error) {
    // The exchange already issued a live family; end it rather than leave an orphan.
    await revokeDeviceTokens(origin, device.refresh_token);
    throw error;
  }
  // A new sign-in replaces the old one; end its family instead of leaving it live for 30 days.
  if (replaced?.schema_version === 3 && replaced.origin === origin) {
    await revokeDeviceTokens(origin, replaced.refresh_token);
  }
  return { profile, origin, ...identity };
};

export const loginAccount = async (
  options: AccountOptions,
  showCode: (url: string, code: string) => void,
  signal?: AbortSignal,
) => {
  const origin = await selectedOrigin(options);
  const { assertCredentialStoreUsable } = await import('../credentials/credentials.ts');
  await assertCredentialStoreUsable();
  const device = await deviceLoginWithNotices(origin, showCode, signal);
  if (device === undefined) {
    const guidance = await accountGuidance({
      ...options,
      apiOrigin: origin,
      allowLoopbackHttp: origin.startsWith('http:'),
    });
    throw new CliError({
      code: 'DEVICE_LOGIN_UNAVAILABLE',
      message: 'This API does not offer built-in browser login.',
      hint: 'Update the server to a version with built-in login, or use an organization API key with MALM_API_KEY or malm login --api-key-env MALM_API_KEY.',
      details: { next_action: guidance.credential_action },
    });
  }
  return saveDeviceLogin(options, { origin, device }, signal);
};

type LogoutResult = {
  profile: string;
  signed_out: boolean;
  /** Only a v3 sign-in talks to the server; `unconfirmed` means it was removed locally only. */
  server_revocation?: 'revoked' | 'unconfirmed';
};

export const logoutAccount = async (options: AccountOptions): Promise<LogoutResult> => {
  const origin = await selectedOrigin(options);
  const profile = await originProfile(origin, options.profile);
  const name = profileEntryName(origin, profile);
  const { readCredentialProfile, removeCredentialProfile } =
    await import('../credentials/credentials.ts');
  const { withCredentialProfileLock } = await import('../credentials/lock.ts');
  // Under the lock, so a refresh in another process cannot write the pair back after removal.
  return withCredentialProfileLock(name, async () => {
    const stored = await readCredentialProfile(name);
    if (stored.status === 'unavailable') {
      throw apiClientError(
        'CREDENTIAL_UNAVAILABLE',
        'The selected secure credential is unavailable.',
      );
    }
    if (stored.status !== 'available' || typeof stored.value !== 'string') {
      return { profile, signed_out: false };
    }
    const account = await parseAccount(options, stored.value);
    if (account.origin !== origin) {
      return { profile, signed_out: false };
    }
    assertOrganization(options.org, account.organization_id);
    // A stored organization key is only forgotten here; `api-keys delete` revokes it on the server.
    if (account.schema_version === 1) {
      return { profile, signed_out: await removeCredentialProfile(name) };
    }
    const revoked = await revokeDeviceTokens(origin, account.refresh_token);
    return {
      profile,
      signed_out: await removeCredentialProfile(name),
      server_revocation: revoked ? 'revoked' : 'unconfirmed',
    };
  });
};
