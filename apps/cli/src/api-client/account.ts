import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { AccountIdentity } from '@malm/contracts';
import {
  accountOptionsSchema,
  apiKeySchema,
  defaultProfile,
  savedAccountSchema,
} from './account.schema.ts';
import { shellArgument } from '../presentation.ts';
import { CliError, type CliErrorCode } from '../errors.ts';
import { apiClientError, readIdentity, registerKeyRefresh } from './client.ts';
import { builtInDeviceLogin, refreshDeviceTokens, revokeDeviceTokens } from './device-login.ts';
import { localServerProfile, resolveApiOrigin, resolveOriginSource } from './origin.ts';

type AccountOptions = z.infer<typeof accountOptionsSchema>;
type SavedAccount = z.infer<typeof savedAccountSchema>;
const selectedOrigin = (options: AccountOptions) =>
  resolveApiOrigin({
    apiOrigin: options.apiOrigin,
    allowLoopbackHttp: options.allowLoopbackHttp,
  });
/**
 * An environment key has no origin. When only the local server record chose the
 * origin, sending it would hand a key meant for another server to loopback HTTP.
 */
const selectedOriginForKey = async (options: AccountOptions, keyEnv: string) => {
  const { origin, fromLocalRecord } = await resolveOriginSource({
    apiOrigin: options.apiOrigin,
    allowLoopbackHttp: options.allowLoopbackHttp,
  });
  if (fromLocalRecord) {
    throw new CliError({
      code: 'KEY_LOCAL_SERVER',
      message: `The API key from the environment was not sent to the recorded local server at ${origin}.`,
      hint: `Unset ${keyEnv} to use the local sign-in, or pass --api-origin to send the key to the server it belongs to.`,
    });
  }
  return origin;
};
/**
 * The credential entry for one origin. The recorded local server owns its
 * origin and keeps the profile it recorded, so a plain `malm login` and
 * `--profile local` share one saved sign-in.
 */
const originProfile = async (origin: string, selected: string): Promise<string> =>
  selected === defaultProfile ? ((await localServerProfile(origin)) ?? selected) : selected;
const originArguments = (origin: string | undefined, profile: string, org: string | undefined) => [
  ...(origin === undefined ? [] : ['--api-origin', origin]),
  '--profile',
  profile,
  ...(org ? ['--org', org] : []),
  ...(origin?.startsWith('http:') ? ['--allow-loopback-http'] : []),
];
export const accountOptionArguments = async (
  selected: z.input<typeof accountOptionsSchema> = {},
) => {
  const options = accountOptionsSchema.parse(selected);
  // Offline guidance (`eval setup --init`, status) names no origin when none is chosen;
  // the command it prints then fails with the actionable ORIGIN_REQUIRED error.
  const origin = await selectedOrigin(options).catch((error: unknown) => {
    if (error instanceof CliError && error.code === 'ORIGIN_REQUIRED') {
      return undefined;
    }
    throw error;
  });
  return originArguments(origin, options.profile, options.org);
};
const loginAction = (argv: string[], cwd = process.cwd()) => ({ argv: [...argv, 'login'], cwd });
export const accountGuidance = async (
  options: z.input<typeof accountOptionsSchema> = {},
  cwd = process.cwd(),
  agentCredentialEnv = 'MALM_API_KEY',
) => {
  const argv = ['malm', ...(await accountOptionArguments(options))];
  const login = loginAction(argv, cwd);
  const credentials = [...argv, 'login', '--api-key-env', agentCredentialEnv];
  const serverChosen = argv.includes('--api-origin');
  return {
    instructions: `${serverChosen ? '' : 'No Malm server is selected. Start the local server with malm server up, or pass --api-origin for another server.\n'}Interactive access where browser login is enabled: ${login.argv.map(shellArgument).join(' ')}. Approve the sign-in in your browser and select your organization.\nFor API-key access, an organization admin can create an organization key with malm api-keys create after signing in; members ask an admin or their server administrator for one; set it in a secret environment variable, then verify and save it: ${credentials.map(shellArgument).join(' ')}.\nAgents: supply ${agentCredentialEnv} through an approved secret environment. Keep its value in the secret store.`,
    credential_action: { argv: credentials, cwd },
    verification_action: { argv: [...argv, 'whoami'], cwd },
    agent_credential_env: agentCredentialEnv,
  };
};
const credentialError = async (
  options: AccountOptions,
  code: CliErrorCode,
  message: string,
  agentCredentialEnv?: string,
) => {
  const guidance = await accountGuidance(options, process.cwd(), agentCredentialEnv);
  return new CliError({
    code,
    message,
    hint: guidance.instructions,
    details: {
      required: 'organization_api_key',
      next_action: guidance.credential_action,
      verification_action: guidance.verification_action,
      agent_credential_env: guidance.agent_credential_env,
    },
  });
};
const entryName = (origin: string, profile: string) =>
  `account:${createHash('sha256').update(origin).digest('hex')}:${profile}`;
/** The exact keyring entry for one origin-bound profile. */
export const profileEntryName = entryName;
const assertOrganization = (expected: string | undefined, actual: string) => {
  if (expected && expected !== actual) {
    throw apiClientError(
      'ORGANIZATION_MISMATCH',
      'The selected credential belongs to a different organization.',
    );
  }
};
const parseAccount = async (options: AccountOptions, value: string): Promise<SavedAccount> => {
  try {
    return savedAccountSchema.parse(JSON.parse(value));
  } catch {
    throw await credentialError(
      options,
      'CREDENTIAL_INVALID',
      'The selected secure credential is invalid.',
    );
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
  if (stored.status !== 'available' || typeof stored.value !== 'string') {
    throw await credentialError(
      options,
      'CREDENTIAL_UNAVAILABLE',
      'The selected secure credential is unavailable.',
    );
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
  origin: string,
  organization: string,
  reused: string | undefined,
  signal?: AbortSignal,
): Promise<string> => {
  const name = entryName(origin, await originProfile(origin, options.profile));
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
export const saveAccount = async (
  options: AccountOptions,
  key: string,
  agentCredentialEnv = 'MALM_API_KEY',
) => {
  const origin = await selectedOriginForKey(options, agentCredentialEnv);
  if (!apiKeySchema.safeParse(key).success || key.startsWith('oauth:')) {
    throw await credentialError(
      options,
      'KEY_INVALID',
      'The organization API key is missing or invalid.',
      agentCredentialEnv,
    );
  }
  const identity = await readIdentity(origin, key);
  if (identity.actor.kind !== 'api-key') {
    throw apiClientError('KEY_INVALID', 'Save an organization API key or use malm login.');
  }
  assertOrganization(options.org, identity.organization.id);
  const { writeCredentialProfile } = await import('../credentials/credentials.ts');
  const profile = await originProfile(origin, options.profile);
  await writeCredentialProfile(
    entryName(origin, profile),
    JSON.stringify({
      schema_version: 1,
      origin,
      organization_id: identity.organization.id,
      api_key: key,
    }),
  );
  return { profile, origin, ...identity };
};

export const loginAccount = async (
  options: AccountOptions,
  showCode: (url: string, code: string) => void,
  signal?: AbortSignal,
) => {
  const origin = await selectedOrigin(options);
  const profile = await originProfile(origin, options.profile);
  const name = entryName(origin, profile);
  const { assertCredentialStoreUsable } = await import('../credentials/credentials.ts');
  await assertCredentialStoreUsable();
  const device = await builtInDeviceLogin(origin, showCode, signal);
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

type LogoutResult = {
  profile: string;
  signed_out: boolean;
  /** Only a v3 sign-in talks to the server; `unconfirmed` means it was removed locally only. */
  server_revocation?: 'revoked' | 'unconfirmed';
};

export const logoutAccount = async (options: AccountOptions): Promise<LogoutResult> => {
  const origin = await selectedOrigin(options);
  const profile = await originProfile(origin, options.profile);
  const name = entryName(origin, profile);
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

export const loadAccount = async (
  options: AccountOptions,
  signal?: AbortSignal,
  identityDetails = false,
) => {
  signal?.throwIfAborted();
  const envKey = process.env['MALM_API_KEY'];
  const origin = await (envKey === undefined
    ? selectedOrigin(options)
    : selectedOriginForKey(options, 'MALM_API_KEY'));
  const profile = await originProfile(origin, options.profile);
  let key = envKey;
  if (key?.startsWith('oauth:')) {
    throw await credentialError(
      options,
      'KEY_INVALID',
      'MALM_API_KEY requires an organization API key.',
    );
  }
  let organization = options.org;
  let deviceProfile = false;
  if (key === undefined) {
    const account = await readSavedAccount(options, entryName(origin, profile), origin);
    assertOrganization(organization, account.organization_id);
    organization = account.organization_id;
    deviceProfile = account.schema_version === 3;
    if (account.schema_version === 3) {
      const current = deviceAccessKey(account);
      key = accessExpiring(account)
        ? await refreshedDeviceKey(options, origin, account.organization_id, undefined, signal)
        : current;
    } else {
      key = account.api_key;
    }
  }
  signal?.throwIfAborted();
  if (!apiKeySchema.safeParse(key).success) {
    throw await credentialError(
      options,
      'KEY_INVALID',
      'The organization API key is missing or invalid.',
    );
  }
  if (deviceProfile && organization) {
    const expected = organization;
    registerKeyRefresh(key, (spent, requestSignal) =>
      refreshedDeviceKey(options, origin, expected, spent, requestSignal),
    );
  }
  const identity = await readIdentity(origin, key, signal, identityDetails);
  assertOrganization(organization, identity.organization.id);
  return { profile, origin, key, identity };
};

export const whoAmI = async (options: AccountOptions) => {
  const { profile, origin, identity } = await loadAccount(options, undefined, true);
  return { profile, origin, ...identity };
};

/** Human label for the credential behind `whoami` and `login`: who, not just the organization. */
export const accountIdentityLine = (identity: AccountIdentity): string =>
  identity.actor.kind === 'user'
    ? `${identity.email ?? identity.username ?? identity.actor.id}${
        identity.role ? ` (${identity.role})` : ''
      }`
    : `API key ${identity.actor.id}`;

export const accountArguments = (
  account: Pick<Awaited<ReturnType<typeof loadAccount>>, 'origin' | 'profile' | 'identity'>,
) => originArguments(account.origin, account.profile, account.identity.organization.id);
