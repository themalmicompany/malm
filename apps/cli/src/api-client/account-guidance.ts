import type { z } from 'zod';
import { accountOptionsSchema, defaultProfile } from './account.schema.ts';
import { shellArgument } from '../presentation.ts';
import { CliError, type CliErrorCode } from '../errors.ts';
import { localServerProfile, resolveApiOrigin, resolveOriginSource } from './origin.ts';

export type AccountOptions = z.infer<typeof accountOptionsSchema>;

export const selectedOrigin = (options: AccountOptions) =>
  resolveApiOrigin({
    apiOrigin: options.apiOrigin,
    allowLoopbackHttp: options.allowLoopbackHttp,
  });
/**
 * An environment key has no origin. When only the local server record chose the
 * origin, sending it would hand a key meant for another server to loopback HTTP.
 */
export const selectedOriginForKey = async (options: AccountOptions, keyEnv: string) => {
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
export const originProfile = async (origin: string, selected: string): Promise<string> =>
  selected === defaultProfile ? ((await localServerProfile(origin)) ?? selected) : selected;
export const originArguments = (
  origin: string | undefined,
  profile: string,
  org: string | undefined,
) => [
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
export const credentialError = async (
  options: AccountOptions,
  failure: { code: CliErrorCode; message: string; agentCredentialEnv?: string; cause?: string },
) => {
  const { code, message, agentCredentialEnv, cause } = failure;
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
      ...(cause === undefined ? {} : { cause }),
    },
  });
};
export const notSignedIn = async (options: AccountOptions) => {
  const login = loginAction(['malm', ...(await accountOptionArguments(options))], process.cwd());
  return new CliError({
    code: 'NOT_SIGNED_IN',
    message: 'You are not signed in.',
    hint: `Sign in with: ${login.argv.map(shellArgument).join(' ')}\nAgents: supply MALM_API_KEY through an approved secret environment.`,
    details: { next_action: login, agent_credential_env: 'MALM_API_KEY' },
  });
};
