import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CliError } from '../errors.ts';
import { createCli } from '../cli.ts';
import { builtInArgv, boundary, userIdentity, useAccountBoundary } from './account.fixture.ts';
import type * as Client from './client.ts';

vi.mock('./client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  readIdentity: (await import('./account.fixture.ts')).boundary.identity,
}));
vi.mock('../credentials/credentials.ts', async () => {
  const { boundary } = await import('./account.fixture.ts');
  return {
    readCredentialProfile: boundary.credential,
    writeCredentialProfile: boundary.save,
    assertCredentialStoreUsable: boundary.probe,
  };
});
vi.mock('./device-login.ts', async () => {
  const { boundary } = await import('./account.fixture.ts');
  return { builtInDeviceLogin: boundary.builtIn, revokeDeviceTokens: boundary.revoke };
});
useAccountBoundary();

const issued = {
  access_token: 'mcli_at_login',
  refresh_token: 'mcli_rt_login',
  access_expires_at: '2026-12-01T00:00:00.000Z',
};

let stdout: string[];
let stderr: string[];
let home: string;
beforeEach(async () => {
  // Login reads the local server record and takes its profile lock under MALM_HOME.
  home = await mkdtemp(join(tmpdir(), 'malm-login-progress-'));
  vi.stubEnv('MALM_HOME', home);
  vi.useFakeTimers();
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('MALM_API_KEY', undefined);
  stdout = [];
  stderr = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  boundary.identity.mockResolvedValue(userIdentity);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

/**
 * A device endpoint that shows its code, then answers after `afterMs` of polling.
 * Resolves once the code is shown, so the clock only moves while login waits.
 */
const devicePolling = (afterMs: number, outcome: () => unknown) =>
  new Promise<void>((shown) => {
    boundary.builtIn.mockImplementation(
      async (_origin: string, showCode: (url: string, code: string) => void) => {
        showCode('https://built-in.invalid/device', 'ABCD-EFGH');
        shown();
        await new Promise((resolve) => setTimeout(resolve, afterMs));
        return outcome();
      },
    );
  });
const login = () =>
  createCli('/unused-package-root').parseAsync([...builtInArgv.slice(1), 'login'], {
    from: 'user',
  });

test('login says what it waits for, then reports the approval, and stdout stays one result', async () => {
  const shown = devicePolling(70_000, () => issued);
  const running = login();
  await shown;
  await vi.advanceTimersByTimeAsync(70_000);
  await running;
  expect(stderr).toStrictEqual([
    'Open https://built-in.invalid/device and enter code ABCD-EFGH.\n',
    'Waiting for approval in the browser.\n',
    'Still waiting for approval.\n',
    'Still waiting for approval.\n',
    'Approval received. Saving your sign-in.\n',
  ]);
  expect(stdout).toHaveLength(1);
  expect(JSON.parse(stdout[0] ?? '')).toMatchObject({
    ok: true,
    data: { organization: userIdentity.organization },
  });
  expect(vi.getTimerCount()).toBe(0);
});

test('an expired code ends the wait with the command to start again', async () => {
  const shown = devicePolling(40_000, () => {
    throw new CliError({
      code: 'DEVICE_CODE_EXPIRED',
      message: 'The login code expired. Run malm login again.',
      hint: 'Start a new sign-in to get a fresh code.',
    });
  });
  const running = login().catch((error: unknown) => error);
  await shown;
  await vi.advanceTimersByTimeAsync(40_000);
  expect(await running).toMatchObject({
    code: 'DEVICE_CODE_EXPIRED',
    message: 'The login code expired. Run malm login again.',
  });
  expect(stderr).toStrictEqual([
    'Open https://built-in.invalid/device and enter code ABCD-EFGH.\n',
    'Waiting for approval in the browser.\n',
    'Still waiting for approval.\n',
  ]);
  expect(stdout).toStrictEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});
