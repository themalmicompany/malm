import { readFile } from 'node:fs/promises';
import { describe, expect, test } from 'vitest';
import { helmImage } from './images.ts';
import { modelConfigSecretName } from './model-gateway.ts';
import { serverUp } from './lifecycle.ts';
import { serverStatePath } from './state.ts';
import { listActiveExecutions } from './active-executions.ts';
import {
  anthropicKey,
  clusterIp,
  controllerImages,
  dockerIpFormat,
  gatewayRespond,
  runner,
  runningServer,
  seedKubeconfig,
  seedState,
  source,
  useGatewayEnvironment,
} from './model-gateway.fixture.ts';

useGatewayEnvironment();

const check = (stdout: string, options: { code?: number; stderr?: string } = {}) =>
  listActiveExecutions(
    () => Promise.resolve({ code: options.code ?? 0, stdout, stderr: options.stderr ?? '' }),
    ['kubectl'],
  );

describe('listActiveExecutions', () => {
  test('lists one evaluation and execution pair per active execution', async () => {
    await expect(check('ev-1 ex-1\nev-2 ex-2\n')).resolves.toStrictEqual([
      'ev-1 ex-1',
      'ev-2 ex-2',
    ]);
  });

  test('lists none when the executions table does not exist yet', async () => {
    await expect(
      check('', { code: 1, stderr: 'ERROR:  relation "malm.executions" does not exist' }),
    ).resolves.toStrictEqual([]);
  });

  test('fails when the active executions cannot be listed', async () => {
    await expect(check('', { code: 1 })).rejects.toMatchObject({
      code: 'ACTIVE_EXECUTIONS_QUERY_FAILED',
    });
  });
});

describe('server up with a different controller release', () => {
  // The new controller ends runs pinned to the replaced release, so the upgrade needs no reset.
  test('upgrades while executions are active', async () => {
    const old = { ...controllerImages, runtime_sha256: 'e'.repeat(64) };
    await seedKubeconfig();
    await seedState({
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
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

    await serverUp(
      { source },
      { providerKeys: { anthropic: anthropicKey }, run, portInUse: () => Promise.resolve(false) },
    );

    expect(calls.some((argv) => argv.includes(helmImage))).toBe(true);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      controller_images: controllerImages,
      status: 'ready',
    });
  });
});
