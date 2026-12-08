import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCli } from '../cli.ts';
import { CliError } from '../errors.ts';

const store = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    getPassword = store.get;
  },
}));

beforeEach(async () => {
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('MALM_API_KEY', undefined);
  vi.stubEnv('MALM_API_ORIGIN', 'https://api.malmhq.com');
  const home = await mkdtemp(join(tmpdir(), 'malm-signed-out-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('MALM_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const whoami = async () => {
  const error: unknown = await createCli('/unused-package-root')
    .parseAsync(['whoami'], { from: 'user' })
    .then(
      () => undefined,
      (caught: unknown) => caught,
    );
  if (!(error instanceof CliError)) {
    throw new Error('whoami did not fail with a CliError');
  }
  const { code, message, hint, details } = error;
  return { code, message, hint, details };
};

test('whoami says not signed in for an empty store and names the cause of a failing one', async () => {
  const login = ['malm', '--api-origin', 'https://api.malmhq.com', '--profile', 'default', 'login'];
  store.get.mockResolvedValueOnce(null);
  expect(await whoami()).toStrictEqual({
    code: 'NOT_SIGNED_IN',
    message: 'You are not signed in.',
    hint: `Sign in with: ${login.join(' ')}\nAgents: supply MALM_API_KEY through an approved secret environment.`,
    details: {
      next_action: { argv: login, cwd: process.cwd() },
      agent_credential_env: 'MALM_API_KEY',
    },
  });

  // The native message may carry secret data and must never reach the output.
  store.get.mockRejectedValueOnce(
    Object.assign(new Error('keychain says sk-secret-value'), { code: 'GenericFailure' }),
  );
  const failed = await whoami();
  const cwd = process.cwd();
  const origin = ['--api-origin', 'https://api.malmhq.com', '--profile', 'default'];
  expect(failed).toStrictEqual({
    code: 'CREDENTIAL_UNAVAILABLE',
    message: 'The selected secure credential is unavailable.',
    hint: `Interactive access where browser login is enabled: malm ${origin.join(' ')} login. Approve the sign-in in your browser and select your organization.\nFor API-key access, an organization admin can create an organization key with malm api-keys create after signing in; members ask an admin or their server administrator for one; set it in a secret environment variable, then verify and save it: malm ${origin.join(' ')} login --api-key-env MALM_API_KEY.\nAgents: supply MALM_API_KEY through an approved secret environment. Keep its value in the secret store.`,
    details: {
      required: 'organization_api_key',
      next_action: { argv: ['malm', ...origin, 'login', '--api-key-env', 'MALM_API_KEY'], cwd },
      verification_action: { argv: ['malm', ...origin, 'whoami'], cwd },
      agent_credential_env: 'MALM_API_KEY',
      cause: 'GenericFailure',
    },
  });
});
