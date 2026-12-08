import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { modelKeyMissingWarning, serverDown, serverUp } from './lifecycle.ts';
import { serverReset } from './operations.ts';
import { modelConfigSecretName } from './model-gateway.ts';
import { helmImage, k3dImage, kubectlImage } from './images.ts';
import { readServerState, serverStatePath } from './state.ts';
import {
  useGatewayEnvironment,
  anthropicKey,
  clusterIp,
  dockerIpFormat,
  memory,
  registryId,
  contentTag,
  catalogSha256,
  keylessControllerImages,
  controllerImages,
  runner,
  kubectlBase,
  helmCommand,
  baseValues,
  gatewayValues,
  configuredValues,
  storedRevisionValues,
  controllerValues,
  source,
  seedState,
  seedKubeconfig,
  runningServer,
  helmReleaseList,
  gatewayRespond,
  disabledApparmorWarning,
} from './model-gateway.fixture.ts';
import { firstReply } from './registry.fixture.ts';

const boundary = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: () => Promise.resolve([]),
}));

useGatewayEnvironment();

const memoryReply = (argv: string[]) =>
  argv.join(' ') === 'docker info --format {{.MemTotal}}'
    ? { stdout: `${String(memory)}\n` }
    : undefined;

const deployedReleaseReply = (argv: string[]) =>
  argv.includes(helmImage) && argv.includes('list') ? helmReleaseList('deployed') : undefined;

const createAdminReply = (argv: string[]) =>
  argv.includes(kubectlImage) && argv.includes('exec')
    ? {
        stdout: `${JSON.stringify({
          command: 'create-admin',
          setPasswordUrl: 'http://127.0.0.1:3100/set-password?token=fixture',
        })}\n`,
      }
    : undefined;

const kubectlReply = (argv: string[]) => (argv.includes(kubectlImage) ? {} : undefined);

const runningInspectReply = (argv: string[]) =>
  argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
    ? runningServer(argv)
    : undefined;

describe('model gateway teardown', () => {
  test('down deletes the recorded Secret by name before the cluster', async () => {
    await seedKubeconfig();
    await seedState({
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
    });
    const { calls, run } = runner(runningServer);

    const result = await serverDown({ run });

    expect(result.removed).toBe(true);
    const deleted = calls.find((argv) => argv.includes(kubectlImage) && argv.includes('delete'));
    expect(deleted).toStrictEqual([
      ...kubectlBase(),
      'delete',
      'secret',
      '--ignore-not-found',
      modelConfigSecretName,
    ]);
    expect(calls.indexOf(deleted ?? [])).toBeLessThan(
      calls.findIndex((argv) => argv.includes(k3dImage) && argv.includes('cluster')),
    );
  });

  test('down leaves a Secret this CLI did not record', async () => {
    await seedKubeconfig();
    await seedState({});
    const { calls, run } = runner(runningServer);

    await serverDown({ run });

    expect(calls.some((argv) => argv.includes(kubectlImage))).toBe(false);
  });

  test.each([
    { key: undefined, images: keylessControllerImages },
    { key: anthropicKey, images: controllerImages },
    { key: anthropicKey, images: keylessControllerImages },
  ])('reset refuses a missing checkout before uninstalling', async ({ key, images }) => {
    vi.stubEnv('ANTHROPIC_API_KEY', key);
    await seedKubeconfig();
    await seedState({
      admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' },
      controller_images: images,
    });
    const { calls, run } = runner((argv) =>
      argv.includes(helmImage) && argv.includes('list')
        ? helmReleaseList('deployed')
        : runningServer(argv),
    );

    await expect(
      serverReset({ yes: true, source: join(source, 'missing') }, { run }),
    ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
    expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
    expect((await readServerState())?.status).toBe('ready');
  });

  test.each(['up', 'reset'])(
    'keyed %s refuses a legacy cluster before Helm mutation',
    async (command) => {
      vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
      await seedKubeconfig();
      await seedState({ admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' } });
      const respond = gatewayRespond();
      const { calls, run } = runner((argv, history) => {
        if (argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-agent-1') {
          return {
            code: 1,
            stderr: 'Error response from daemon: No such container: k3d-malm-agent-1',
          };
        }
        if (argv.includes(helmImage) && argv.includes('list')) {
          return helmReleaseList('deployed');
        }
        return argv[1] === 'inspect' ? runningServer(argv) : respond(argv, history);
      });

      const result =
        command === 'up'
          ? serverUp(
              { source },
              { run, portInUse: () => Promise.resolve(false), stdinIsTty: false },
            )
          : serverReset({ yes: true, source }, { run });
      await expect(result).rejects.toMatchObject({
        code: 'SERVER_CLUSTER_OUTDATED',
        message: 'The local cluster is missing its owned 128-PID preparation node.',
      });
      expect(
        calls.filter((argv) => argv.includes(helmImage) && !argv.includes('list')),
      ).toStrictEqual([]);
      expect((await readServerState())?.status).toBe('ready');
    },
  );

  test('--claude-plan reset runs the controller preflight without a key', async () => {
    await seedKubeconfig();
    await seedState({ admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' } });
    const respond = gatewayRespond();
    const { calls, run } = runner((argv, history) => {
      if (argv[1] === 'inspect' && argv.at(-1) === 'k3d-malm-agent-1') {
        return {
          code: 1,
          stderr: 'Error response from daemon: No such container: k3d-malm-agent-1',
        };
      }
      if (argv.includes(helmImage) && argv.includes('list')) {
        return helmReleaseList('deployed');
      }
      return argv[1] === 'inspect' ? runningServer(argv) : respond(argv, history);
    });

    await expect(
      serverReset({ yes: true, source, claudePlan: true }, { run }),
    ).rejects.toMatchObject({
      code: 'SERVER_CLUSTER_OUTDATED',
    });
    expect(
      calls.filter((argv) => argv.includes(helmImage) && !argv.includes('list')),
    ).toStrictEqual([]);
  });

  test('keyed reset checks for runtime inputs before uninstalling an unsealed release', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    await seedKubeconfig();
    await seedState({ admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' } });
    await rm(join(source, 'apps/api/scripts/build-local-runtime.sh'));
    const { calls, run } = runner((argv) =>
      argv.includes(helmImage) && argv.includes('list')
        ? helmReleaseList('deployed')
        : runningServer(argv),
    );

    await expect(serverReset({ yes: true, source }, { run })).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
      message:
        'The Malm source checkout is missing inputs for the local runtime catalog: apps/api/scripts/build-local-runtime.sh.',
    });
    expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
    expect((await readServerState())?.status).toBe('ready');
  });

  test('keyed reset rebuilds an unsealed runtime and replaces the recorded gateway Secret', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    await seedKubeconfig();
    await seedState({
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
      model_gateway_address: clusterIp,
      admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' },
    });
    const respond = gatewayRespond({ namespaceExists: true, secretExists: true });
    const { calls, run } = runner(
      firstReply([
        memoryReply,
        deployedReleaseReply,
        createAdminReply,
        runningInspectReply,
        respond,
      ]),
    );

    const result = await serverReset({ yes: true, source }, { run, stdinIsTty: false });
    expect(result.warnings).toStrictEqual([disabledApparmorWarning]);
    const publish = calls.findIndex((argv) =>
      argv.includes('infra/images/publish-local-runtime-images.py'),
    );
    const seal = calls.findIndex((argv) => argv.includes('--runtime-images'));
    expect(publish).toBeGreaterThan(-1);
    expect(calls[publish]?.at(-1)).toBe(catalogSha256);
    expect(seal).toBeGreaterThan(publish);
    expect((await readServerState())?.controller_images?.runtime_catalog_sha256).toBe(
      catalogSha256,
    );

    const deleted = calls.find(
      (argv) =>
        argv.includes(kubectlImage) &&
        argv.includes('delete') &&
        argv.includes(modelConfigSecretName),
    );
    expect(deleted).toStrictEqual([
      ...kubectlBase(),
      'delete',
      'secret',
      '--ignore-not-found',
      modelConfigSecretName,
    ]);
    const helmCalls = calls.filter((argv) => argv.includes(helmImage) && argv.includes('upgrade'));
    expect(helmCalls).toStrictEqual([
      helmCommand([...baseValues, ...gatewayValues, ...storedRevisionValues], {
        network: 'k3d-malm',
      }),
      helmCommand([...baseValues, ...configuredValues, ...storedRevisionValues], {
        phase: 'upgrade',
        network: 'k3d-malm',
        controller: controllerValues((await readServerState())?.controller_id),
      }),
    ]);
  });

  test('a keyless reset of an activated install reinstalls with the controller off', async () => {
    const controllerId = 'a0000000-0000-4000-8000-000000000032';
    await seedKubeconfig();
    await seedState({
      controller_images: controllerImages,
      controller_id: controllerId,
      trial_apparmor: 'local-unavailable',
      model_gateway_address: clusterIp,
      admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' },
    });
    const { calls, run } = runner(
      firstReply([
        memoryReply,
        deployedReleaseReply,
        createAdminReply,
        kubectlReply,
        runningServer,
      ]),
    );

    const result = await serverReset({ yes: true, source }, { run, stdinIsTty: false });

    expect(result.warnings).toStrictEqual([modelKeyMissingWarning]);
    const helmCalls = calls.filter((argv) => argv.includes(helmImage) && argv.includes('upgrade'));
    expect(helmCalls).toStrictEqual([helmCommand(baseValues, { network: 'k3d-malm' })]);
    expect(helmCalls.some((argv) => argv.includes('controller.enabled=true'))).toBe(false);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toStrictEqual({
      schema_version: 2,
      runtime: 'k3d',
      cluster: 'malm',
      registry: 'malm-registry',
      registry_created: true,
      registry_container_id: registryId,
      status: 'ready',
      port: 3100,
      origin: 'http://127.0.0.1:3100',
      profile: 'local',
      image_tag: contentTag,
      admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' },
      pki_created: true,
      registry_secrets_created: true,
      controller_images: controllerImages,
      controller_id: controllerId,
    });
  });

  test('a failed reset uninstall keeps the activation marker and gateway address', async () => {
    await seedKubeconfig();
    await seedState({
      controller_images: controllerImages,
      controller_id: 'a0000000-0000-4000-8000-000000000033',
      trial_apparmor: 'local-unavailable',
      model_gateway_address: clusterIp,
      admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' },
    });
    const { run } = runner((argv) => {
      if (argv.includes(helmImage) && argv.includes('list')) {
        return {
          stdout: JSON.stringify([
            { name: 'malm', namespace: 'malm', revision: '2', status: 'deployed' },
          ]),
        };
      }
      if (argv.includes(helmImage) && argv.includes('uninstall')) {
        return { code: 1, stderr: 'simulated uninstall failure' };
      }
      return runningServer(argv);
    });

    await expect(
      serverReset({ yes: true, source }, { run, stdinIsTty: false }),
    ).rejects.toMatchObject({ code: 'RESET_UNINSTALL_FAILED' });
    // A retry must still see a potentially live controller and protect its
    // namespace: the resume guard needs both the AppArmor marker and the
    // gateway address the controller was installed with.
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      trial_apparmor: 'local-unavailable',
      controller_id: 'a0000000-0000-4000-8000-000000000033',
      model_gateway_address: clusterIp,
    });
  });

  test('a keyed up after a failed reset uninstall resumes instead of pruning controller values', async () => {
    const controllerId = 'a0000000-0000-4000-8000-000000000034';
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    await seedKubeconfig();
    await seedState({
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
      controller_images: controllerImages,
      controller_id: controllerId,
      trial_apparmor: 'local-unavailable',
      model_gateway_address: clusterIp,
      admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' },
    });
    const failed = runner((argv) => {
      if (argv.includes(helmImage) && argv.includes('list')) {
        return {
          stdout: JSON.stringify([
            { name: 'malm', namespace: 'malm', revision: '2', status: 'deployed' },
          ]),
        };
      }
      if (argv.includes(helmImage) && argv.includes('uninstall')) {
        return { code: 1, stderr: 'simulated uninstall failure' };
      }
      if (argv.at(-1) === '/sys/module/apparmor/parameters/enabled') {
        return { stdout: 'N\n' };
      }
      return runningServer(argv);
    });

    await expect(
      serverReset({ yes: true, source }, { run: failed.run, stdinIsTty: false }),
    ).rejects.toMatchObject({ code: 'RESET_UNINSTALL_FAILED' });
    const respond = gatewayRespond({ namespaceExists: true, secretExists: true });
    const retry = runner((argv, calls) =>
      argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
        ? runningServer(argv)
        : respond(argv, calls),
    );
    await serverUp(
      { source },
      {
        run: retry.run,
        imageTag: contentTag,
        portInUse: () => Promise.resolve(false),
        stdinIsTty: false,
      },
    );

    // The release is still installed, so `up` resumes it with the recorded
    // address in the first controller upgrade; an address-free first upgrade
    // would drop the controller chart values and its trials Namespace.
    expect(
      retry.calls.filter((argv) => argv.includes(helmImage) && argv.includes('upgrade')),
    ).toStrictEqual([
      helmCommand([...baseValues, ...configuredValues, ...storedRevisionValues], {
        phase: 'upgrade',
        network: 'k3d-malm',
        controller: controllerValues(controllerId),
      }),
    ]);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      status: 'ready',
      controller_id: controllerId,
      trial_apparmor: 'local-unavailable',
      model_gateway_address: clusterIp,
    });
  });
});
