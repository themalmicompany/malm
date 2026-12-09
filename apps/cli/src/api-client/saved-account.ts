import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { parseJson } from '@malm/contracts';
import { apiKeySchema, savedAccountSchema } from './account.schema.ts';
import { ApiHttpError, apiClientError, readIdentity, registerKeyRefresh } from './client.ts';
import { refreshDeviceTokens } from './device-login.ts';
import { readServerApiKey } from '../server/api-key-file.ts';
import { CliError } from '../errors.ts';
import { localServerProfile } from './origin.ts';
import {
  credentialError,
  notSignedIn,
  originProfile,
  selectedOrigin,
  selectedOriginForKey,
  type AccountOptions,
} from './account-guidance.ts';

export type SavedAccount = z.infer<typeof savedAccountSchema>;

/** The exact keyring entry for one origin-bound profile. */
export const profileEntryName = (origin: string, profile: string) =>
  `account:${createHash('sha256').update(origin).digest('hex')}:${profile}`;
export const assertOrganization = (expected: string | undefined, actual: string) => {
  if (expected && expected !== actual) {
    throw apiClientError(
      'ORGANIZATION_MISMATCH',
      'The selected credential belongs to a different organization.',
    );
  }
};
export const parseAccount = async (
  options: AccountOptions,
  value: string,
): Promise<SavedAccount> => {
  try {
    return savedAccountSchema.parse(parseJson(value));
  } catch {
    throw await credentialError(options, {
      code: 'CREDENTIAL_INVALID',
      message: 'The selected secure credential is invalid.',
    });
  }
};
/**
 * Reads a saved profile and rejects one that is missing or bound to another origin.
 * Logout keeps its own path: there a missing entry is a result, not a failure.
 */
const readSavedAccount = async (
  options: AccountOptions,
  name: string,
  origin: string,
): Promise<SavedAccount> => {
  const { readCredentialProfile } = await import('../credentials/credentials.ts');
  const stored = await readCredentialProfile(name);
  if (stored.status === 'missing') {
    throw await notSignedIn(options);
  }
  if (stored.status !== 'available' || typeof stored.value !== 'string') {
    throw await credentialError(options, {
      code: 'CREDENTIAL_UNAVAILABLE',
      message: 'The selected secure credential is unavailable.',
      cause: stored.cause ?? 'UnknownError',
    });
  }
  const account = await parseAccount(options, stored.value);
  if (account.origin !== origin) {
    throw apiClientError('ORIGIN_MISMATCH', 'The saved credential belongs to another API origin.');
  }
  return account;
};
/** Refresh a little before the server would refuse the access token. */
const DEVICE_REFRESH_MARGIN_MS = 60_000;
const accessExpiring = (account: Extract<SavedAccount, { schema_version: 3 }>) =>
  Date.parse(account.access_expires_at) - DEVICE_REFRESH_MARGIN_MS <= Date.now();
const deviceAccessKey = (account: Extract<SavedAccount, { schema_version: 3 }>) =>
  `oauth:${account.access_token}`;

/**
 * Re-reads a v3 profile under the profile lock and refreshes once when the paired
 * access token is spent. `reused` is the token a request just had refused: another
 * process may already have replaced it.
 */
const refreshedDeviceKey = async (
  options: AccountOptions,
  target: { origin: string; organization: string; reused: string | undefined },
  signal?: AbortSignal,
): Promise<string> => {
  const { origin, organization, reused } = target;
  const name = profileEntryName(origin, await originProfile(origin, options.profile));
  const { writeCredentialProfile } = await import('../credentials/credentials.ts');
  const { withCredentialProfileLock } = await import('../credentials/lock.ts');
  return withCredentialProfileLock(
    name,
    async () => {
      const account = await readSavedAccount(options, name, origin);
      // A login in another terminal may have replaced the sign-in; never move a running command.
      if (account.schema_version !== 3 || account.organization_id !== organization) {
        throw apiClientError(
          'CREDENTIAL_CHANGED',
          'The saved sign-in changed while this command ran.',
        );
      }
      const superseded = reused !== undefined && account.access_token !== reused;
      const expiring = accessExpiring(account);
      // Another process may already have replaced the refused token; reuse its pair.
      if (superseded || (reused === undefined && !expiring)) {
        return deviceAccessKey(account);
      }
      // Not the command's signal: once the server rotates, losing the answer spends the family.
      const pair = await refreshDeviceTokens(origin, account.refresh_token);
      try {
        await writeCredentialProfile(
          name,
          JSON.stringify({
            schema_version: 3,
            origin,
            organization_id: account.organization_id,
            access_token: pair.access_token,
            refresh_token: pair.refresh_token,
            access_expires_at: pair.access_expires_at,
          }),
        );
      } catch {
        // The old pair is already spent, so finish this command with the new one.
        process.stderr.write(
          'Malm could not save the refreshed sign-in. Run malm login before your next command.\n',
        );
      }
      return `oauth:${pair.access_token}`;
    },
    signal,
  );
};
/** The key behind the saved profile: a stored API key, or a device access token refreshed when spent. */
const savedAccountKey = async (
  options: AccountOptions,
  where: { origin: string; profile: string },
  signal?: AbortSignal,
) => {
  const { origin, profile } = where;
  const account = await readSavedAccount(options, profileEntryName(origin, profile), origin);
  assertOrganization(options.org, account.organization_id);
  const organization = account.organization_id;
  if (account.schema_version !== 3) {
    return { key: account.api_key, organization, deviceProfile: false };
  }
  const key = accessExpiring(account)
    ? await refreshedDeviceKey(options, { origin, organization, reused: undefined }, signal)
    : deviceAccessKey(account);
  return { key, organization, deviceProfile: true };
};

/**
 * The local server never uses the keychain: `malm server up` saved its organization
 * API key in a user-only file. Undefined when `origin` is some other server.
 */
const localServerKey = async (origin: string, organization: string | undefined) => {
  if ((await localServerProfile(origin)) === undefined) {
    return undefined;
  }
  const key = await readServerApiKey();
  if (key === undefined) {
    throw new CliError({
      code: 'CREDENTIAL_UNAVAILABLE',
      message: 'The local server API key file is missing.',
      hint: 'Run malm server up to create a new one.',
    });
  }
  return { key, organization, deviceProfile: false };
};

/** The key a command runs with: MALM_API_KEY when set, else the local server's key file, else the saved profile. */
const accountKey = async (options: AccountOptions, signal?: AbortSignal) => {
  const envKey = process.env['MALM_API_KEY'];
  const origin = await (envKey === undefined
    ? selectedOrigin(options)
    : selectedOriginForKey(options, 'MALM_API_KEY'));
  const profile = await originProfile(origin, options.profile);
  if (envKey?.startsWith('oauth:')) {
    throw await credentialError(options, {
      code: 'KEY_INVALID',
      message: 'MALM_API_KEY requires an organization API key.',
    });
  }
  const local = envKey === undefined ? await localServerKey(origin, options.org) : undefined;
  const chosen =
    envKey === undefined
      ? (local ?? (await savedAccountKey(options, { origin, profile }, signal)))
      : { key: envKey, organization: options.org, deviceProfile: false };
  return { profile, origin, localServer: local !== undefined, ...chosen };
};

/** The local server's key expires after 90 days or can be deleted; only `up` can save a new one. */
const localKeyRefused = (error: unknown) =>
  error instanceof ApiHttpError && error.status === 401
    ? new CliError(
        {
          code: error.code,
          message: error.message,
          hint: 'The local server refused its saved API key. Run malm server up to save a new one.',
          ...(error.details ? { details: error.details } : {}),
        },
        'external',
      )
    : error;

export const loadAccount = async (
  options: AccountOptions,
  signal?: AbortSignal,
  identityDetails = false,
) => {
  signal?.throwIfAborted();
  const { profile, origin, key, organization, deviceProfile, localServer } = await accountKey(
    options,
    signal,
  );
  signal?.throwIfAborted();
  if (!apiKeySchema.safeParse(key).success) {
    throw await credentialError(options, {
      code: 'KEY_INVALID',
      message: 'The organization API key is missing or invalid.',
    });
  }
  if (deviceProfile && organization) {
    registerKeyRefresh(key, (spent, requestSignal) =>
      refreshedDeviceKey(options, { origin, organization, reused: spent }, requestSignal),
    );
  }
  const identity = await readIdentity(origin, key, signal, identityDetails).catch(
    (error: unknown) => {
      throw localServer ? localKeyRefused(error) : error;
    },
  );
  assertOrganization(organization, identity.organization.id);
  return { profile, origin, key, identity };
};

export const whoAmI = async (options: AccountOptions) => {
  const { profile, origin, identity } = await loadAccount(options, undefined, true);
  return { profile, origin, ...identity };
};
