import { readFile } from 'node:fs/promises';
import { describe, expect, test, vi } from 'vitest';
import { helmImage } from './images.ts';
import { serverUp } from './lifecycle.ts';
import { serverStatePath } from './state.ts';
import { CliError } from '../errors.ts';
import { refuseActiveExecutionsOnReleaseChange } from './active-executions.ts';
import {
  anthropicKey,
  clusterIp,
  controllerImages,
  dockerIpFormat,
  gatewayRespond,
  runner,
  runningServer,
  seedState,
  source,
  useGatewayEnvironment,
} from './model-gateway.fixture.ts';

vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: vi.fn(),
  listCredentialProfiles: () => Promise.resolve([]),
}));

useGatewayEnvironment();

const newRelease = { ...controllerImages, runtime_sha256: 'e'.repeat(64) };
const keyed = { trial_apparmor: 'local-unavailable' as const, controller_images: controllerImages };

const check = (
  stdout: string,
  options: {
    existing?: Parameters<typeof refuseActiveExecutionsOnReleaseChange>[2];
    next?: typeof newRelease;
    code?: number;
    stderr?: string;
  } = {},
) => {
  const calls: string[][] = [];
  const run = (argv: string[]) => {
    calls.push(argv);
    return Promise.resolve({ code: options.code ?? 0, stdout, stderr: options.stderr ?? '' });
  };
  const result = refuseActiveExecutionsOnReleaseChange(
    run,
    ['kubectl'],
    'existing' in options ? options.existing : keyed,
    options.next ?? newRelease,
  );
  return { calls, result };
};

describe('refuseActiveExecutionsOnReleaseChange', () => {
  test('refuses and lists active executions when the release differs', async () => {
    const failure = await check('ev-1 ex-1\nev-2 ex-2\n').result.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CliError);
    expect(String(failure)).toContain('ex-1, ex-2');
    expect(failure).toMatchObject({
      code: 'EXECUTIONS_ACTIVE',
      details: { executions: 'ev-1/ex-1,ev-2/ex-2' },
      hint: 'Wait for them to finish, or stop each one with malm execution cancel --evaluation <id> --execution <id>, then run malm server up again.',
    });
  });

  test('proceeds when none are active', async () => {
    await expect(check('').result).resolves.toBeUndefined();
  });

  test('proceeds without querying when the release is the same', async () => {
    const { calls, result } = check('ev-1 ex-1\n', { next: controllerImages });
    await expect(result).resolves.toBeUndefined();
    expect(calls).toStrictEqual([]);
  });

  test('proceeds without querying when no controller was ever enabled', async () => {
    const { calls, result } = check('ev-1 ex-1\n', { existing: undefined });
    await expect(result).resolves.toBeUndefined();
    expect(calls).toStrictEqual([]);
  });

  test('proceeds when the executions table does not exist yet', async () => {
    await expect(
      check('', { code: 1, stderr: 'ERROR:  relation "malm.executions" does not exist' }).result,
    ).resolves.toBeUndefined();
  });

  test('refuses when the active executions cannot be listed', async () => {
    await expect(check('', { code: 1 }).result).rejects.toMatchObject({
      code: 'ACTIVE_EXECUTIONS_QUERY_FAILED',
    });
  });
});

describe('server up with a different controller release', () => {
  test('refuses while executions are active, before the record or Helm change', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    const old = { ...controllerImages, runtime_sha256: 'e'.repeat(64) };
    await seedState({
      controller_images: old,
      controller_id: 'a0000000-0000-4000-8000-000000000040',
      trial_apparmor: 'local-unavailable',
      model_gateway_address: clusterIp,
    });
    const respond = gatewayRespond({ namespaceExists: true, secretExists: true });
    const { calls, run } = runner((argv, calls) =>
      argv.includes('deploy/malm-postgresql')
        ? { stdout: 'ev-1 ex-1\n' }
        : argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
          ? runningServer(argv)
          : respond(argv, calls),
    );

    await expect(
      serverUp({ source }, { run, portInUse: () => Promise.resolve(false), stdinIsTty: false }),
    ).rejects.toMatchObject({ code: 'EXECUTIONS_ACTIVE' });

    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      controller_images: old,
      status: 'ready',
    });
  });
});
