import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { serverDown, serverUp } from './lifecycle.ts';
import { serverReset } from './operations.ts';
import { modelConfigSecretName } from './model-gateway.ts';
import { helmImage, k3dImage, kubectlEntrypoint } from './images.ts';
import { runProcess } from './process.ts';
import { readK3dServerState, serverDirectory, serverStatePath } from './state.ts';
import {
  useGatewayEnvironment,
  anthropicKey,
  clusterIp,
  dockerIpFormat,
  registryId,
  contentTag,
  keylessControllerImages,
  controllerImages,
  runner,
  kubectlBase,
  helmCommand,
  baseValues,
  configuredValues,
  storedRevisionValues,
  controllerValues,
  source,
  seedState,
  seedKubeconfig,
  runningServer,
  helmReleaseList,
  gatewayRespond,
} from './model-gateway.fixture.ts';
import { createAdminReply, firstReply, memoryReply } from './registry.fixture.ts';

useGatewayEnvironment();

const deployedReleaseReply = (argv: string[]) =>
  argv.includes(helmImage) && argv.includes('list') ? helmReleaseList('deployed') : undefined;

const kubectlReply = (argv: string[]) => (argv.includes(kubectlEntrypoint) ? {} : undefined);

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
    const deleted = calls.find(
      (argv) => argv.includes(kubectlEntrypoint) && argv.includes('delete'),
    );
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

  test('down stops the detached runtime image download before removing the server directory', async () => {
    await seedKubeconfig();
    await seedState({});
    const download = spawn(
      process.execPath,
      ['-e', 'setInterval(() => undefined, 1000)', 'server', 'runtime-images'],
      { detached: true, stdio: 'ignore' },
    );
    download.unref();
    const pid = download.pid ?? 0;
    await writeFile(join(serverDirectory(), 'runtime-images.pid'), String(pid));
    const { run } = runner(runningServer);
    const exited = new Promise((resolve) => download.once('exit', resolve));

    // `ps` is real here: the stop only kills a process whose command line is the download.
    await serverDown({
      run: (argv, options) => (argv[0] === 'ps' ? runProcess(argv) : run(argv, options)),
    });

    await exited;
    expect(() => process.kill(pid, 0)).toThrow();
    await expect(readFile(join(serverDirectory(), 'runtime-images.pid'))).rejects.toThrow();
  });

  test('down leaves a Secret this CLI did not record', async () => {
    await seedKubeconfig();
    await seedState({});
    const { calls, run } = runner(runningServer);

    await serverDown({ run });

    expect(calls.some((argv) => argv.includes(kubectlEntrypoint))).toBe(false);
  });

  test.each([keylessControllerImages, controllerImages])(
    'reset refuses a missing checkout before uninstalling',
    async (images) => {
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
      expect((await readK3dServerState())?.status).toBe('ready');
    },
  );

  test('keyed up refuses a legacy cluster before Helm mutation', async () => {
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

    const result = serverUp(
      { source },
      { providerKeys: { anthropic: anthropicKey }, run, portInUse: () => Promise.resolve(false) },
    );
    await expect(result).rejects.toMatchObject({
      code: 'SERVER_CLUSTER_OUTDATED',
      message: 'The local cluster is missing its owned 128-PID preparation node.',
    });
    expect(
      calls.filter((argv) => argv.includes(helmImage) && !argv.includes('list')),
    ).toStrictEqual([]);
    expect((await readK3dServerState())?.status).toBe('ready');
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

    expect(result.warnings).toStrictEqual([]);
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

  test('an up after a failed reset uninstall resumes instead of pruning controller values', async () => {
    const controllerId = 'a0000000-0000-4000-8000-000000000034';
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
