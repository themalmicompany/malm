import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CliError } from '../errors.ts';
import { loadAccount, saveAccount } from './account.ts';
import { inspectEvaluation } from './management/evaluation.ts';
import { createCli } from '../cli.ts';
import { resolveApiOrigin, selectedLocalServer } from './origin.ts';
import {
  serverKubeconfigPath,
  readServerState,
  serverStatePath,
  writeServerState,
} from '../server/state.ts';

const localOrigin = 'http://127.0.0.1:3100';
const otherOrigin = 'https://other.invalid';
const id = '20000000-0000-4000-8000-000000000001';
const localId = '20000000-0000-4000-8000-000000000002';
const sha = 'a'.repeat(64);
let home: string;

const writeRecord = (status: 'ready' | 'in_progress') =>
  writeServerState({
    schema_version: 2,
    runtime: 'k3d',
    cluster: 'malm',
    registry: 'malm-registry',
    registry_created: true,
    status,
    port: 3100,
    origin: localOrigin,
    profile: 'local',
  });
const rejection = async (action: Promise<unknown>) => {
  try {
    await action;
  } catch (error) {
    if (error instanceof CliError) {
      return { code: error.code, message: error.message, hint: error.hint };
    }
    throw error;
  }
  throw new Error('expected a CliError');
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'malm-local-origin-'));
  vi.stubEnv('MALM_HOME', home);
  vi.stubEnv('MALM_API_ORIGIN', undefined);
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('MALM_API_KEY', 'fixture-only-key');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

const options = { profile: 'default', allowLoopbackHttp: false };
const notReady = {
  code: 'SERVER_NOT_READY',
  message: 'The local server record is not ready, so Malm did not choose a server.',
  hint: 'Run malm server up to finish starting it, malm server down to remove it, or pass --api-origin to use another server.',
};
const keyRefused = (variable: string) => ({
  code: 'KEY_LOCAL_SERVER',
  message: `The API key from the environment was not sent to the recorded local server at ${localOrigin}.`,
  hint: `Unset ${variable} to use the local sign-in, or pass --api-origin to send the key to the server it belongs to.`,
});
const lockEntry = (origin: string, evaluationId: string) => ({
  origin,
  organization_id: id,
  config: 'eval.json',
  evaluation_id: evaluationId,
  revision: 1,
  config_sha256: sha,
  input_reference: { key: 'inputs', sha256: sha, bytes: 0, revision: 1 },
  files: [],
  connections: {},
  observations: {},
});
const writeLock = async (...entries: ReturnType<typeof lockEntry>[]) => {
  await mkdir(join(home, 'project', '.malm'), { recursive: true });
  await writeFile(
    join(home, 'project', '.malm', 'eval.lock.json'),
    JSON.stringify({ schema_version: 1, entries }),
  );
};
const inspect = (account: Parameters<typeof inspectEvaluation>[2] = options) =>
  inspectEvaluation(join(home, 'project'), 'eval.json', account);
const inspected = (origin: string, evaluationId: string, loopback: boolean) => {
  const cwd = join(home, 'project');
  const path = join(cwd, 'eval.json');
  const scope = ['malm', '--api-origin', origin, '--profile', 'default', '--org', id];
  const flag = loopback ? ['--allow-loopback-http'] : [];
  const shown = scope.map((part) => `'${part}'`).join(' ');
  const shownFlag = flag.map((part) => `'${part}'`).join(' ');
  const command = [shown, shownFlag].filter(Boolean).join(' ');
  return {
    configuration: {
      status: 'missing',
      path,
      error_code: 'LOCAL_FILE_MISSING',
      validation: {
        code: 'LOCAL_FILE_MISSING',
        message: 'The selected local JSON file does not exist.',
        hint: 'Check the path or create the evaluation configuration before repeating the command.',
        details: { path },
      },
    },
    last_synchronization: {
      evaluation_id: evaluationId,
      revision: 1,
      matches_local_configuration: false,
      server_revision: 'not_checked',
    },
    pending_synchronization: null,
    receipt_error: null,
    scope_error: null,
    next: 'Restore the original configuration for the retained setup; do not initialize a replacement draft.',
    next_action: null,
    setup_action: null,
    account_setup: {
      instructions: [
        `Interactive access where browser login is enabled: ${command} 'login'. Approve the sign-in in your browser and select your organization.`,
        `For API-key access, an organization admin can create an organization key with malm api-keys create after signing in; members ask an admin or their server administrator for one; set it in a secret environment variable, then verify and save it: ${command} 'login' '--api-key-env' 'MALM_API_KEY'.`,
        'Agents: supply MALM_API_KEY through an approved secret environment. Keep its value in the secret store.',
      ].join('\n'),
      credential_action: {
        argv: [...scope, ...flag, 'login', '--api-key-env', 'MALM_API_KEY'],
        cwd,
      },
      verification_action: { argv: [...scope, ...flag, 'whoami'], cwd },
      agent_credential_env: 'MALM_API_KEY',
    },
  };
};

test('an environment key is never sent to an origin only the local record chose', async () => {
  await writeRecord('ready');
  expect(await rejection(loadAccount(options))).toStrictEqual(keyRefused('MALM_API_KEY'));
  expect(await rejection(saveAccount(options, 'fixture-only-key'))).toStrictEqual(
    keyRefused('MALM_API_KEY'),
  );
});

test('login --api-key-env names the variable it refused', async () => {
  await writeRecord('ready');
  vi.stubEnv('OTHER_KEY', 'fixture-only-key');
  const program = createCli('/unused-package-root');
  expect(
    await rejection(program.parseAsync(['login', '--api-key-env', 'OTHER_KEY'], { from: 'user' })),
  ).toStrictEqual(keyRefused('OTHER_KEY'));
});

test('an explicit origin equal to the local one accepts the environment key', async () => {
  await writeRecord('ready');
  // An oauth: key is refused before any request, which proves the origin gate passed without a network call.
  expect(
    await rejection(
      saveAccount(
        { apiOrigin: localOrigin, profile: 'default', allowLoopbackHttp: true },
        'oauth:x',
      ),
    ),
  ).toStrictEqual({
    code: 'KEY_INVALID',
    message: 'The organization API key is missing or invalid.',
    hint: [
      `Interactive access where browser login is enabled: 'malm' '--api-origin' '${localOrigin}' '--profile' 'default' '--allow-loopback-http' 'login'. Approve the sign-in in your browser and select your organization.`,
      `For API-key access, an organization admin can create an organization key with malm api-keys create after signing in; members ask an admin or their server administrator for one; set it in a secret environment variable, then verify and save it: 'malm' '--api-origin' '${localOrigin}' '--profile' 'default' '--allow-loopback-http' 'login' '--api-key-env' 'MALM_API_KEY'.`,
      'Agents: supply MALM_API_KEY through an approved secret environment. Keep its value in the secret store.',
    ].join('\n'),
  });
});

test('with no record and no --api-origin the error says how to choose a server', async () => {
  expect(await rejection(resolveApiOrigin({ allowLoopbackHttp: false }))).toStrictEqual({
    code: 'ORIGIN_REQUIRED',
    message: 'No API origin was chosen and no local server is recorded.',
    hint: 'Run malm server up to start a local server, or pass --api-origin (or set MALM_API_ORIGIN) to use another server.',
  });
});

test('an unreadable record is an error, not the hosted API', async () => {
  await mkdir(dirname(serverStatePath()), { recursive: true });
  await writeFile(serverStatePath(), '{not json');
  expect(await rejection(resolveApiOrigin({ allowLoopbackHttp: false }))).toStrictEqual({
    code: 'SERVER_STATE_INVALID',
    message: 'The local server record is unreadable.',
    hint: `Inspect ${serverStatePath()}. If no local server is running, remove that file together with ${serverKubeconfigPath()} and remove any leftover k3d-malm containers with Docker. Or pass --api-origin to use another server.`,
  });
  expect(await resolveApiOrigin({ apiOrigin: otherOrigin, allowLoopbackHttp: false })).toBe(
    otherOrigin,
  );
});

test('an in-progress record makes origin selection fail instead of using the hosted API', async () => {
  await writeRecord('in_progress');
  expect(await rejection(resolveApiOrigin({ allowLoopbackHttp: false }))).toStrictEqual(notReady);
  expect(await resolveApiOrigin({ allowLoopbackHttp: false, apiOrigin: otherOrigin })).toBe(
    otherOrigin,
  );
});

test('plan checks refuse a record that is not ready', async () => {
  await writeRecord('in_progress');
  expect(await rejection(selectedLocalServer({ allowLoopbackHttp: false }))).toStrictEqual(
    notReady,
  );
});

test('inspect keeps the origin a lock entry names over the recorded local server', async () => {
  await writeRecord('ready');
  await writeLock(lockEntry(otherOrigin, id));
  expect(await inspect()).toStrictEqual(inspected(otherOrigin, id, false));
});

test('inspect keeps a single retained origin even when the local record is in progress', async () => {
  await writeRecord('in_progress');
  await writeLock(lockEntry(otherOrigin, id));
  expect(await inspect()).toStrictEqual(inspected(otherOrigin, id, false));
});

test('inspect with entries for two origins picks the ready local server', async () => {
  await writeRecord('ready');
  await writeLock(lockEntry(otherOrigin, id), lockEntry(localOrigin, localId));
  expect(await inspect()).toStrictEqual(inspected(localOrigin, localId, true));
});

test('inspect applies --org before deciding the retained origin is ambiguous', async () => {
  const otherOrg = '20000000-0000-4000-8000-000000000009';
  await writeRecord('in_progress');
  await writeLock(lockEntry(otherOrigin, id), {
    ...lockEntry('https://third.invalid', localId),
    organization_id: otherOrg,
  });
  expect(await inspect({ ...options, org: id })).toStrictEqual(inspected(otherOrigin, id, false));
});

test('inspect with entries for two other origins asks for --api-origin', async () => {
  await writeRecord('ready');
  await writeLock(lockEntry(otherOrigin, id), lockEntry('https://third.invalid', localId));
  expect(await rejection(inspect())).toStrictEqual({
    code: 'SETUP_ORIGIN_AMBIGUOUS',
    message: `eval.json is retained for more than one API origin: ${otherOrigin}, https://third.invalid.`,
    hint: 'Pass --api-origin with the origin to inspect.',
  });
});

test('inspect raises SERVER_NOT_READY when nothing retained names an origin', async () => {
  await writeRecord('in_progress');
  expect(await rejection(inspect())).toStrictEqual(notReady);
});

test('an unreadable record keeps the original error exit code and details', async () => {
  await mkdir(dirname(serverStatePath()), { recursive: true });
  await writeFile(serverStatePath(), '{not json');
  const original = await readServerState().catch((error: unknown) => error);
  const caught = await resolveApiOrigin({ allowLoopbackHttp: false }).catch((e: unknown) => e);
  const fields = (error: unknown) => {
    if (!(error instanceof CliError)) {
      throw new Error('expected a CliError');
    }
    return { details: error.details, exitCode: error.exitCode, retryable: error.retryable };
  };
  expect(fields(caught)).toStrictEqual(fields(original));
});
