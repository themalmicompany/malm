import { describe, expect, test, vi } from 'vitest';
import { modelGatewayTlsSecretName, serverUp } from './lifecycle.ts';
import { modelConfigSecretName } from './model-gateway.ts';
import { helmImage, k3sImage, kubectlImage } from './images.ts';
import { readServerState } from './state.ts';
import {
  useGatewayEnvironment,
  anthropicKey,
  openaiKey,
  clusterIp,
  dockerAddresses,
  dockerIpFormat,
  contentTag,
  controllerImages,
  response,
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

const boundary = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: () => Promise.resolve([]),
}));

useGatewayEnvironment();

describe('model gateway install', () => {
  test.each(['name=apparmor', 'name=apparmor,profile=custom-profile'])(
    'builds parser-equipped k3s nodes on Linux Docker with %s',
    async (securityOption) => {
      vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
      const respond = gatewayRespond();
      const { calls, inputs, run } = runner((argv, seen) => {
        if (argv[0] === 'docker' && argv[1] === 'info' && argv[3]?.includes('.SecurityOptions')) {
          return { stdout: `${securityOption}\n` };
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
        return respond(argv, seen);
      });
      await serverUp(
        { source },
        {
          run,
          platform: { platform: 'linux' },
          portInUse: () => Promise.resolve(false),
          stdinIsTty: false,
        },
      );
      const build = calls.findIndex(
        (argv) => argv.includes('malm-local/k3s:apparmor') && argv.includes('build'),
      );
      const cluster = calls.findIndex(
        (argv) => argv.includes('cluster') && argv.includes('create'),
      );
      expect(calls[build]).toStrictEqual([
        'docker',
        'build',
        '--build-arg',
        `K3S_IMAGE=${k3sImage}`,
        '--tag',
        'malm-local/k3s:apparmor',
        '-',
      ]);
      expect(inputs[build]).toBe('FROM scratch\n');
      expect(build).toBeLessThan(cluster);
      expect(calls[cluster]).toContain(
        '/sys/kernel/security:/sys/kernel/security:ro@server:0;agent:0;agent:1',
      );
      expect(calls[cluster]).toContain('malm-local/k3s:apparmor');
      expect((await readServerState())?.trial_apparmor).toBe('required');
    },
  );

  test('a keyless up on an AppArmor host creates parser-equipped nodes, so keys or a plan can follow without recreating them', async () => {
    const respond = gatewayRespond();
    const { calls, run } = runner((argv, seen) =>
      argv[0] === 'docker' && argv[1] === 'info' && argv[3]?.includes('.SecurityOptions')
        ? { stdout: 'name=apparmor\nname=seccomp,profile=builtin\n' }
        : respond(argv, seen),
    );
    await serverUp(
      { source },
      {
        run,
        platform: { platform: 'darwin' },
        portInUse: () => Promise.resolve(false),
        stdinIsTty: false,
      },
    );
    const cluster = calls.find((argv) => argv.includes('cluster') && argv.includes('create'));
    expect(cluster).toContain('malm-local/k3s:apparmor');
    expect(cluster).toContain(
      '/sys/kernel/security:/sys/kernel/security:ro@server:0;agent:0;agent:1',
    );
    expect(cluster).not.toContain(k3sImage);
  });

  test('refuses to seal a catalog whose runtime image failed registry verification', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    const respond = gatewayRespond();
    const { calls, run } = runner((argv, calls) =>
      argv.includes('infra/images/publish-local-runtime-images.py')
        ? { code: 1, stderr: 'runtime registry did not verify the catalog image' }
        : respond(argv, calls),
    );
    await expect(
      serverUp({ source }, { run, portInUse: () => Promise.resolve(false), stdinIsTty: false }),
    ).rejects.toMatchObject({ code: 'CONTROLLER_IMAGE_PUSH_FAILED' });
    expect(calls.some((argv) => argv.includes('--runtime-images'))).toBe(false);
    expect((await readServerState())?.controller_images).toBeUndefined();
  });

  test('refuses to enable the controller when CoreDNS has no ready IPv4 endpoint', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    const respond = gatewayRespond();
    const { calls, run } = runner((argv, calls) =>
      argv.includes('endpointslices.discovery.k8s.io') ? { stdout: '' } : respond(argv, calls),
    );
    await expect(
      serverUp({ source }, { run, portInUse: () => Promise.resolve(false), stdinIsTty: false }),
    ).rejects.toMatchObject({ code: 'LOCAL_TRIAL_ADDRESS_INVALID' });
    expect(calls.some((argv) => argv.includes('controller.enabled=true'))).toBe(false);
    expect((await readServerState())?.controller_id).toBeUndefined();
  });

  test('installs the gateway values, then upgrades with the Service address', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    vi.stubEnv('OPENAI_API_KEY', openaiKey);
    const { calls, run } = runner(gatewayRespond());

    const result = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    );

    expect(result.warnings).toStrictEqual([disabledApparmorWarning]);
    // Every node shares the host kernel, so the first node without AppArmor decides.
    expect(
      calls.filter((argv) => argv[0] === 'docker' && argv[1] === 'exec' && argv[3] !== 'crictl'),
    ).toStrictEqual([
      ['docker', 'exec', 'k3d-malm-server-0', 'cat', '/sys/module/apparmor/parameters/enabled'],
    ]);
    const recorded = await readServerState();
    expect(recorded?.controller_id).toMatch(/^[a-f0-9-]{36}$/u);
    const helmCalls = calls.filter((argv) => argv.includes(helmImage));
    expect(helmCalls).toStrictEqual([
      helmCommand([...baseValues, ...gatewayValues], { network: 'k3d-malm' }),
      helmCommand([...baseValues, ...configuredValues], {
        phase: 'upgrade',
        network: 'k3d-malm',
        controller: controllerValues(recorded?.controller_id, [
          'claude-sonnet-5-5',
          'gpt-5.5',
          'gpt-5.6-sol',
        ]),
      }),
    ]);
    expect(calls.filter((argv) => argv.includes(kubectlImage))).toStrictEqual([
      [...kubectlBase(), 'get', 'namespace', 'malm', '--ignore-not-found', '--output', 'name'],
      [...kubectlBase(), 'create', 'namespace', 'malm'],
      [...kubectlBase({ stdin: true }), 'create', '-f', '-'],
      [...kubectlBase({ stdin: true }), 'apply', '-f', '-'],
      [
        ...kubectlBase(),
        'get',
        'secret',
        'malm-connections',
        '--ignore-not-found',
        '--output',
        'json',
      ],
      [...kubectlBase({ stdin: true }), 'create', '-f', '-'],
      [
        ...kubectlBase(),
        'get',
        'service',
        'malm-model-gateway',
        '--output',
        'jsonpath={.spec.clusterIP}',
      ],
      [...kubectlBase(), 'get', 'service', 'malm-api', '--output', 'jsonpath={.spec.clusterIP}'],
      [
        ...kubectlBase().slice(0, -1),
        'kube-system',
        'get',
        'endpointslices.discovery.k8s.io',
        '--selector',
        'kubernetes.io/service-name=kube-dns',
        '--output',
        'jsonpath={range .items[?(@.addressType=="IPv4")]}{range .endpoints[?(@.conditions.ready==true)]}{.addresses[*]}{" "}{end}{end}',
      ],
      [
        ...kubectlBase(),
        'get',
        'secret',
        '--selector',
        'app.kubernetes.io/instance=malm,app.kubernetes.io/component=model-gateway',
        '--output',
        'name',
      ],
      [...kubectlBase(), 'delete', 'secret', '--ignore-not-found', modelGatewayTlsSecretName],
    ]);
    expect(calls.filter((argv) => argv[3] === dockerIpFormat)).toStrictEqual(
      Object.keys(dockerAddresses).map((name) => [
        'docker',
        'inspect',
        '--format',
        dockerIpFormat,
        name,
      ]),
    );
  });

  test('--claude-plan installs the gateway and controller with no provider key', async () => {
    const { calls, inputs, run } = runner(gatewayRespond());

    const result = await serverUp(
      { source, claudePlan: true },
      { run, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    );

    expect(result.warnings).toStrictEqual([disabledApparmorWarning]);
    const recorded = await readServerState();
    expect(calls.filter((argv) => argv.includes(helmImage))).toStrictEqual([
      helmCommand([...baseValues, ...gatewayValues], { network: 'k3d-malm' }),
      helmCommand([...baseValues, ...configuredValues], {
        phase: 'upgrade',
        network: 'k3d-malm',
        controller: controllerValues(recorded?.controller_id, ['claude-sonnet-5-5'], []),
      }),
    ]);
    const secret = inputs.find((input) => input?.includes('gateway.json'));
    expect(secret).toBeDefined();
    expect(secret).toContain('\\"providers\\":[]');
  });

  test('persists the owner before the enabling upgrade and reuses it on retry', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    const first = runner(gatewayRespond());
    let ownerBeforeUpgrade: string | undefined;
    const up = { source };
    const noPortConflict = () => Promise.resolve(false);
    await expect(
      serverUp(up, {
        run: async (argv, options) => {
          if (argv.includes('controller.enabled=true')) {
            const record = await readServerState();
            ownerBeforeUpgrade = record?.controller_id;
            expect(record).toMatchObject({
              status: 'in_progress',
              trial_apparmor: 'local-unavailable',
              model_gateway_address: clusterIp,
            });
            expect(argv).toContain(`controller.id=${ownerBeforeUpgrade ?? ''}`);
            return { code: 1, stdout: '', stderr: 'simulated interruption' };
          }
          return first.run(argv, options);
        },
        portInUse: noPortConflict,
      }),
    ).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
    expect(ownerBeforeUpgrade).toMatch(/^[a-f0-9-]{36}$/u);

    const respond = gatewayRespond({ namespaceExists: true, secretExists: true });
    const retry = runner((argv, calls) => {
      if (argv.includes(helmImage) && argv.includes('list')) {
        return helmReleaseList('failed');
      }
      return argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
        ? runningServer(argv)
        : respond(argv, calls);
    });
    await serverUp(up, { run: retry.run, portInUse: noPortConflict });
    expect(
      retry.calls.filter((argv) => argv.includes(helmImage) && argv.includes('upgrade')),
    ).toStrictEqual([
      helmCommand([...baseValues, ...configuredValues, ...storedRevisionValues], {
        phase: 'upgrade',
        network: 'k3d-malm',
        controller: controllerValues(ownerBeforeUpgrade),
      }),
    ]);
    expect((await readServerState())?.controller_id).toBe(ownerBeforeUpgrade);
  });

  test.each(['missing', 'failed', 'deleting', 'active', 'foreign', 'changed'] as const)(
    'retries a failed first install with a %s migration Job',
    async (survivor) => {
      vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
      await seedKubeconfig();
      const controllerId = 'a0000000-0000-4000-8000-000000000035';
      await seedState({
        status: 'in_progress',
        controller_images: controllerImages,
        controller_id: controllerId,
      });
      const respond = gatewayRespond({ namespaceExists: true });
      const job = 'jobs.batch/malm-migrate';
      const jobPath = '/apis/batch/v1/namespaces/malm/jobs/malm-migrate';
      let jobExists = survivor !== 'missing';
      let deletionStarted = survivor === 'deleting';
      let freshMigration = false;
      const { calls, inputs, run } = runner((argv, calls) => {
        if (argv.includes(helmImage) && argv.includes('list')) {
          return helmReleaseList('failed');
        }
        if (argv.includes(helmImage) && argv.includes('--replace')) {
          if (jobExists) {
            return { code: 1, stderr: 'Helm reused the surviving install migration Job' };
          }
          freshMigration = true;
        }
        if (argv.includes(kubectlImage) && argv.includes('malm-trials')) {
          return {};
        }
        if (argv.includes('serviceaccount/malm')) {
          return {
            stdout: [
              'deployment.apps/malm-postgresql',
              'service/malm-postgresql',
              'persistentvolumeclaim/malm-postgresql',
              'serviceaccount/malm',
              'secret/malm-credentials',
            ].join('\n'),
          };
        }
        if (argv.includes(job) && argv.includes('get')) {
          return jobExists
            ? {
                stdout: JSON.stringify({
                  metadata: {
                    uid: 'original-uid',
                    resourceVersion: '123',
                    labels: { 'app.kubernetes.io/managed-by': 'Helm' },
                    annotations: {
                      'meta.helm.sh/release-name': survivor === 'foreign' ? 'other' : 'malm',
                      'meta.helm.sh/release-namespace': 'malm',
                    },
                    ...(deletionStarted ? { deletionTimestamp: '2026-12-02T18:00:00Z' } : {}),
                  },
                  status:
                    survivor === 'active'
                      ? { active: 1, failed: 1 }
                      : {
                          conditions: [
                            { type: 'Failed', status: 'True', reason: 'DeadlineExceeded' },
                          ],
                        },
                }),
              }
            : {};
        }
        if (argv.includes(jobPath)) {
          if (survivor === 'changed') {
            return { code: 1, stderr: 'Conflict: UID precondition failed' };
          }
          deletionStarted = true;
          return {};
        }
        if (argv.includes(job) && argv.includes('wait') && deletionStarted) {
          jobExists = false;
          return {};
        }
        return argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
          ? runningServer(argv)
          : respond(argv, calls);
      });

      const up = serverUp(
        { source },
        { run, imageTag: contentTag, portInUse: () => Promise.resolve(false), stdinIsTty: false },
      );
      if (survivor === 'active' || survivor === 'foreign' || survivor === 'changed') {
        await expect(up).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
        expect(calls.some((argv) => argv.includes('/chart'))).toBe(false);
        expect(jobExists).toBe(true);
      } else {
        await up;
        expect(freshMigration).toBe(true);
        expect(
          calls.filter((argv) => argv.includes(helmImage) && argv.includes('/chart')),
        ).toStrictEqual([
          helmCommand([...baseValues, ...gatewayValues], {
            phase: 'replace',
            network: 'k3d-malm',
          }),
          helmCommand([...baseValues, ...configuredValues], {
            phase: 'upgrade',
            network: 'k3d-malm',
            controller: controllerValues(controllerId),
          }),
        ]);
      }

      expect(await readServerState()).toMatchObject({ controller_id: controllerId });
      expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
      const deletes = calls.flatMap((argv, index) =>
        argv.includes('delete') && !argv.includes(modelGatewayTlsSecretName) ? [index] : [],
      );
      if (survivor === 'failed' || survivor === 'changed') {
        expect(
          deletes.map((index) => {
            const body: unknown = JSON.parse(inputs[index] ?? 'null');
            return { argv: calls[index], body };
          }),
        ).toStrictEqual([
          {
            argv: [...kubectlBase({ stdin: true }), 'delete', '--raw', jobPath, '-f', '-'],
            body: {
              apiVersion: 'v1',
              kind: 'DeleteOptions',
              preconditions: { uid: 'original-uid', resourceVersion: '123' },
              propagationPolicy: 'Foreground',
            },
          },
        ]);
      } else {
        expect(deletes).toStrictEqual([]);
      }
    },
  );

  test('an overlapping activation cannot replace the retained volume owner', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    await seedKubeconfig();
    await seedState({
      controller_images: controllerImages,
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
    });
    const respond = gatewayRespond({ namespaceExists: true, secretExists: true });
    const tools = runner((argv, calls) =>
      argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
        ? runningServer(argv)
        : respond(argv, calls),
    );
    const startedUpgrade = Promise.withResolvers<string | undefined>();
    const finishUpgrade = Promise.withResolvers<undefined>();
    const up = { source };
    const dependencies = { imageTag: contentTag, portInUse: () => Promise.resolve(false) };
    const first = serverUp(up, {
      ...dependencies,
      run: async (argv, options) => {
        if (argv.includes('controller.enabled=true')) {
          startedUpgrade.resolve(argv.find((arg) => arg.startsWith('controller.id=')));
          await finishUpgrade.promise;
          return response({ code: 1, stderr: 'simulated interruption after volume init' });
        }
        return tools.run(argv, options);
      },
    });
    const result = first.catch((error: unknown) => error);
    let volumeOwner: string | undefined;
    try {
      volumeOwner = await Promise.race([
        startedUpgrade.promise,
        result.then((error) => {
          throw error;
        }),
      ]);
      expect(volumeOwner).toMatch(/^controller\.id=[a-f0-9-]{36}$/u);
      const callsBefore = tools.calls.length;
      await expect(serverUp(up, { ...dependencies, run: tools.run })).rejects.toMatchObject({
        code: 'SERVER_MUTATION_BUSY',
      });
      expect(tools.calls).toHaveLength(callsBefore);
      expect(volumeOwner?.slice('controller.id='.length)).toBe(
        (await readServerState())?.controller_id,
      );
    } finally {
      finishUpgrade.resolve(undefined);
      expect(await result).toMatchObject({ code: 'INSTALL_FAILED' });
    }

    tools.calls.length = 0;
    await serverUp(up, { ...dependencies, run: tools.run });
    const upgrades = tools.calls.filter(
      (argv) => argv.includes(helmImage) && argv.includes('upgrade'),
    );
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]).toContain(volumeOwner);
    expect(volumeOwner?.slice('controller.id='.length)).toBe(
      (await readServerState())?.controller_id,
    );
  });

  test.each(['../../bad-id', 'AAAAAAAA-0000-4000-8000-000000000001'])(
    'refuses a malformed recorded owner before running tools (%s)',
    async (controller_id) => {
      await seedState({ controller_id });
      const { calls, run } = runner(gatewayRespond());
      await expect(serverUp({ source }, { run })).rejects.toMatchObject({
        code: 'SERVER_STATE_INVALID',
      });
      expect(calls).toStrictEqual([]);
    },
  );

  test('refuses an unrecognized recorded AppArmor mode before running tools', async () => {
    await seedState({ trial_apparmor: 'unconfined' });
    const { calls, run } = runner(gatewayRespond());
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'SERVER_STATE_INVALID',
    });
    expect(calls).toStrictEqual([]);
  });

  test('refuses an activation marker without the owner id before running tools', async () => {
    await seedState({ trial_apparmor: 'local-unavailable', model_gateway_address: clusterIp });
    const { calls, run } = runner(gatewayRespond());
    await expect(serverUp({ source }, { run })).rejects.toMatchObject({
      code: 'SERVER_STATE_INVALID',
    });
    expect(calls).toStrictEqual([]);
  });

  test.each([
    ['k3d-malm-agent-0', { code: 0, stdout: '1.2.3.4,controller.fleetId=evil' }],
    ['k3d-malm-agent-1', { code: 1, stdout: '' }],
    ['k3d-malm-registry', { code: 1, stdout: '172.18.0.4' }],
    ['malm-api', { code: 0, stdout: 'fd00::1' }],
  ] as const)(
    'refuses unsafe address output for %s before enabling the controller',
    async (name, output) => {
      vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
      const respond = gatewayRespond();
      const { run, calls } = runner((argv, calls) =>
        (argv[3] === dockerIpFormat || argv.includes('service')) && argv.includes(name)
          ? output
          : respond(argv, calls),
      );
      await expect(
        serverUp({ source }, { run, portInUse: () => Promise.resolve(false) }),
      ).rejects.toMatchObject({
        code: 'LOCAL_TRIAL_ADDRESS_INVALID',
        message: `Could not read a valid IPv4 address for ${name}.`,
      });
      expect(calls.some((argv) => argv.includes('controller.enabled=true'))).toBe(false);
    },
  );
});
