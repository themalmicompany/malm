import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  modelGatewayTlsSecretName,
  modelKeyMissingWarning,
  serverDown,
  serverUp,
} from './lifecycle.ts';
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
} from './model-gateway.fixture.ts';

const boundary = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: () => Promise.resolve([]),
}));

useGatewayEnvironment();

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

  test('keyed reset refuses stock AppArmor nodes before uninstalling', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    await seedKubeconfig();
    await seedState({ admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' } });
    const { calls, run } = runner((argv) => {
      if (argv.includes(helmImage) && argv.includes('list')) {
        return helmReleaseList('deployed');
      }
      if (argv.at(-1) === '/sys/module/apparmor/parameters/enabled') {
        return { stdout: 'Y\n' };
      }
      if (argv.at(-1) === '/sys/kernel/security/apparmor/profiles') {
        return {
          stdout:
            'cri-containerd.apparmor.d (enforce)\nmalm-kubernetes-trial-v1 (enforce)\nmalm-buildkit-userns-v1 (unconfined)\n',
        };
      }
      if (argv[3] === '/sbin/apparmor_parser') {
        return { code: 127 };
      }
      return runningServer(argv);
    });
    await expect(serverReset({ yes: true, source }, { run })).rejects.toMatchObject({
      code: 'APPARMOR_FALLBACK_REFUSED',
    });
    expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
    expect((await readServerState())?.status).toBe('ready');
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
    const { calls, run } = runner((argv, calls) => {
      const command = argv.join(' ');
      if (command === 'docker info --format {{.MemTotal}}') {
        return { stdout: `${String(memory)}\n` };
      }
      if (argv.includes(helmImage) && argv.includes('list')) {
        return {
          stdout: JSON.stringify([
            { name: 'malm', namespace: 'malm', revision: '2', status: 'deployed' },
          ]),
        };
      }
      if (argv.includes(kubectlImage)) {
        if (argv.includes('exec')) {
          return {
            stdout: `${JSON.stringify({
              command: 'create-admin',
              setPasswordUrl: 'http://127.0.0.1:3100/set-password?token=fixture',
            })}\n`,
          };
        }
      }
      if (argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat) {
        return runningServer(argv);
      }
      return respond(argv, calls);
    });

    const result = await serverReset({ yes: true, source }, { run, stdinIsTty: false });
    expect(result.warnings).toStrictEqual([]);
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
      helmCommand(source, [...baseValues, ...gatewayValues, ...storedRevisionValues], {
        network: 'k3d-malm',
      }),
      helmCommand(source, [...baseValues, ...configuredValues, ...storedRevisionValues], {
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
    const { calls, run } = runner((argv) => {
      const command = argv.join(' ');
      if (command === 'docker info --format {{.MemTotal}}') {
        return { stdout: `${String(memory)}\n` };
      }
      if (argv.includes(helmImage) && argv.includes('list')) {
        return {
          stdout: JSON.stringify([
            { name: 'malm', namespace: 'malm', revision: '2', status: 'deployed' },
          ]),
        };
      }
      if (argv.includes(kubectlImage)) {
        if (argv.includes('exec')) {
          return {
            stdout: `${JSON.stringify({
              command: 'create-admin',
              setPasswordUrl: 'http://127.0.0.1:3100/set-password?token=fixture',
            })}\n`,
          };
        }
        return {};
      }
      return runningServer(argv);
    });

    const result = await serverReset({ yes: true, source }, { run, stdinIsTty: false });

    expect(result.warnings).toStrictEqual([modelKeyMissingWarning]);
    const helmCalls = calls.filter((argv) => argv.includes(helmImage) && argv.includes('upgrade'));
    expect(helmCalls).toStrictEqual([helmCommand(source, baseValues, { network: 'k3d-malm' })]);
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
      helmCommand(source, [...baseValues, ...configuredValues, ...storedRevisionValues], {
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

  test.each([
    'missing',
    'failed bootstrap',
    'failed bootstrap without PostgreSQL PVC',
    'failed bootstrap without PostgreSQL init ConfigMap',
    'failed bootstrap with prerequisites',
    'orphaned trials',
    'orphaned builder',
    'orphaned Service',
    'uninstalling',
    'missing gateway',
  ] as const)(
    'a keyed up after an interrupted reset handles %s release evidence',
    async (teardown) => {
      const controllerId = 'a0000000-0000-4000-8000-000000000035';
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
      let interrupted = false;
      let bootstrapped = false;
      let interruptedBootstrap = false;
      let failedBootstrap = false;
      let leftovers = true;
      let bootstrapLeftovers = false;
      const retriesFailedBootstrap = teardown.startsWith('failed bootstrap');
      const needsReplacement =
        retriesFailedBootstrap && teardown !== 'failed bootstrap with prerequisites';
      const missingResource =
        teardown === 'failed bootstrap without PostgreSQL PVC'
          ? 'persistentvolumeclaim/malm-postgresql'
          : teardown === 'failed bootstrap without PostgreSQL init ConfigMap'
            ? 'configmap/malm-postgresql-init'
            : undefined;
      const respond = gatewayRespond({ namespaceExists: true, secretExists: true });
      const { calls, run } = runner((argv, calls) => {
        if (argv.includes(helmImage) && argv.includes('list')) {
          if (!interrupted || bootstrapped) {
            return helmReleaseList('deployed');
          }
          if (failedBootstrap || teardown === 'missing gateway') {
            return helmReleaseList('failed');
          }
          return teardown === 'uninstalling' ? helmReleaseList('uninstalling') : { stdout: '[]' };
        }
        if (argv.includes(helmImage) && argv.includes('uninstall')) {
          interrupted = true;
          if (teardown === 'orphaned trials') {
            return {};
          }
          throw new Error('simulated exit before clearing the activation marker');
        }
        if (
          argv.includes(helmImage) &&
          (argv.includes('--install') || argv.includes('--replace'))
        ) {
          if (retriesFailedBootstrap && !failedBootstrap) {
            failedBootstrap = true;
            return { code: 1, stderr: 'simulated failure before creating the gateway Service' };
          }
          if (failedBootstrap && needsReplacement && argv.includes('--install')) {
            return { code: 1, stderr: 'pre-upgrade migration lacks a bootstrap prerequisite' };
          }
          bootstrapped = true;
        }
        if (argv.includes(kubectlImage) && argv.includes('get')) {
          if (argv.includes('namespace') && argv.includes('malm-trials')) {
            if (leftovers && teardown === 'orphaned builder') {
              return { stdout: 'namespace/malm-builder' };
            }
            const trialsRemain =
              bootstrapLeftovers || (leftovers && teardown === 'orphaned trials');
            return { stdout: trialsRemain ? 'namespace/malm-trials' : '' };
          }
          if (argv.includes('deployment') && argv.includes('--ignore-not-found')) {
            return { stdout: bootstrapLeftovers ? 'deployment.apps/malm-controller' : '' };
          }
          if (argv.includes('serviceaccount/malm')) {
            const survivors = [
              'deployment/malm-postgresql',
              'service/malm-postgresql',
              'serviceaccount/malm',
              'secret/malm-credentials',
              'persistentvolumeclaim/malm-postgresql',
              'configmap/malm-postgresql-init',
            ];
            return {
              stdout:
                teardown === 'failed bootstrap'
                  ? ''
                  : survivors
                      .filter((resource) => resource !== missingResource && argv.includes(resource))
                      .map((resource) => resource.replace(/^deployment\//u, 'deployment.apps/'))
                      .join('\n'),
            };
          }
          if (argv.includes('deployment,statefulset,service')) {
            return {
              stdout:
                leftovers && teardown === 'orphaned Service' ? 'service/malm-model-gateway' : '',
            };
          }
          if (argv.includes('malm-model-gateway')) {
            if (!bootstrapped) {
              return { code: 1, stderr: 'simulated Service not found' };
            }
            if (teardown === 'missing' && !interruptedBootstrap) {
              interruptedBootstrap = true;
              throw new Error('simulated exit after bootstrap before pinning gateway TLS');
            }
          }
        }
        if (argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat) {
          return runningServer(argv);
        }
        return respond(argv, calls);
      });
      const reset = serverReset({ yes: true, source }, { run });
      if (teardown === 'orphaned trials') {
        await expect(reset).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
        await expect(reset).rejects.toThrow('namespace/malm-trials');
        expect(calls.some((argv) => argv.includes('delete'))).toBe(false);
      } else {
        await expect(reset).rejects.toThrow('simulated exit before clearing the activation marker');
      }
      expect(await readServerState()).toMatchObject({
        status: 'in_progress',
        controller_id: controllerId,
        trial_apparmor: 'local-unavailable',
      });
      calls.length = 0;
      const retry = () =>
        serverUp(
          { source },
          {
            run,
            imageTag: contentTag,
            portInUse: () => Promise.resolve(false),
            stdinIsTty: false,
          },
        );
      if (teardown === 'missing' || retriesFailedBootstrap) {
        if (teardown === 'missing') {
          await expect(retry()).rejects.toThrow(
            'simulated exit after bootstrap before pinning gateway TLS',
          );
        } else {
          await expect(retry()).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
          expect(bootstrapped).toBe(false);
          await expect(readServerState()).resolves.toMatchObject({ controller_id: controllerId });
          bootstrapLeftovers = true;
          const beforeRefusal = calls.length;
          await expect(retry()).rejects.toMatchObject({
            code: 'INSTALL_FAILED',
            details: { leftovers: 'namespace/malm-trials, deployment.apps/malm-controller' },
          });
          expect(
            calls
              .slice(beforeRefusal)
              .some((argv) => argv.includes('/chart') || argv.includes('delete')),
          ).toBe(false);
          bootstrapLeftovers = false;
        }
        expect((await readServerState())?.model_gateway_address).toBeUndefined();
        await retry();
        expect(
          calls.filter((argv) => argv.includes(helmImage) && argv.includes('/chart')),
        ).toStrictEqual([
          helmCommand(source, [...baseValues, ...gatewayValues, ...storedRevisionValues], {
            network: 'k3d-malm',
          }),
          helmCommand(source, [...baseValues, ...gatewayValues, ...storedRevisionValues], {
            ...(needsReplacement ? { phase: 'replace' } : {}),
            network: 'k3d-malm',
          }),
          helmCommand(source, [...baseValues, ...configuredValues, ...storedRevisionValues], {
            phase: 'upgrade',
            network: 'k3d-malm',
            controller: controllerValues(controllerId),
          }),
        ]);
        expect(await readServerState()).toMatchObject({
          status: 'ready',
          controller_id: controllerId,
        });
        expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
        expect(calls.filter((argv) => argv.includes('delete'))).toStrictEqual([
          [...kubectlBase(), 'delete', 'secret', '--ignore-not-found', modelGatewayTlsSecretName],
        ]);
      } else {
        const refused = retry();
        await expect(refused).rejects.toMatchObject({
          code: teardown === 'missing gateway' ? 'MODEL_GATEWAY_QUERY_FAILED' : 'INSTALL_FAILED',
        });
        await expect(refused).rejects.toHaveProperty(
          'hint',
          expect.stringContaining('malm server down'),
        );
        expect(calls.some((argv) => argv.includes('upgrade') || argv.includes('delete'))).toBe(
          false,
        );
        expect(await readServerState()).toMatchObject({
          controller_id: controllerId,
          trial_apparmor: 'local-unavailable',
        });
        const leftoverResources: Partial<Record<typeof teardown, string>> = {
          'orphaned trials': 'namespace/malm-trials',
          'orphaned builder': 'namespace/malm-builder',
          'orphaned Service': 'service/malm-model-gateway',
        };
        const resource = leftoverResources[teardown];
        if (resource) {
          await expect(refused).rejects.toMatchObject({
            details: { leftovers: resource },
          });
          await expect(refused).rejects.toThrow(resource);
          calls.length = 0;
          leftovers = false;
          await retry();
          expect(await readServerState()).toMatchObject({
            status: 'ready',
            controller_id: controllerId,
          });
        }
      }
      const firstHelmCall = calls.find((argv) => argv.includes(helmImage));
      expect(firstHelmCall).toContain('list');
      expect(firstHelmCall).toContain('--all');
    },
  );
});
