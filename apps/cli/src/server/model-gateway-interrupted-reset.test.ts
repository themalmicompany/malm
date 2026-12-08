import { describe, expect, test, vi } from 'vitest';
import { modelGatewayTlsSecretName, serverUp } from './lifecycle.ts';
import { serverReset } from './operations.ts';
import { modelConfigSecretName } from './model-gateway.ts';
import { helmImage, kubectlImage } from './images.ts';
import { readServerState } from './state.ts';
import {
  useGatewayEnvironment,
  anthropicKey,
  clusterIp,
  dockerIpFormat,
  contentTag,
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
import type { Reply } from './registry.fixture.ts';

const boundary = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: () => Promise.resolve([]),
}));

useGatewayEnvironment();

const teardowns = [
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
] as const;
type Teardown = (typeof teardowns)[number];

const controllerId = 'a0000000-0000-4000-8000-000000000035';
const exitBeforeMarker = 'simulated exit before clearing the activation marker';
const exitBeforeTlsPin = 'simulated exit after bootstrap before pinning gateway TLS';

/** What the release, namespaces and bootstrap resources look like after a reset stopped part-way. */
const interruptedRelease = (teardown: Teardown) => {
  const state = {
    interrupted: false,
    bootstrapped: false,
    interruptedBootstrap: false,
    failedBootstrap: false,
    leftovers: true,
    bootstrapLeftovers: false,
  };
  const retriesFailedBootstrap = teardown.startsWith('failed bootstrap');
  const needsReplacement =
    retriesFailedBootstrap && teardown !== 'failed bootstrap with prerequisites';
  const missingResource =
    teardown === 'failed bootstrap without PostgreSQL PVC'
      ? 'persistentvolumeclaim/malm-postgresql'
      : teardown === 'failed bootstrap without PostgreSQL init ConfigMap'
        ? 'configmap/malm-postgresql-init'
        : undefined;

  const helmListReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes(helmImage) || !argv.includes('list')) {
      return undefined;
    }
    if (!state.interrupted || state.bootstrapped) {
      return helmReleaseList('deployed');
    }
    if (state.failedBootstrap || teardown === 'missing gateway') {
      return helmReleaseList('failed');
    }
    return teardown === 'uninstalling' ? helmReleaseList('uninstalling') : { stdout: '[]' };
  };
  const helmUninstallReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes(helmImage) || !argv.includes('uninstall')) {
      return undefined;
    }
    state.interrupted = true;
    if (teardown === 'orphaned trials') {
      return {};
    }
    throw new Error(exitBeforeMarker);
  };
  const failBootstrap = (argv: string[]): Reply | undefined => {
    if (retriesFailedBootstrap && !state.failedBootstrap) {
      state.failedBootstrap = true;
      return { code: 1, stderr: 'simulated failure before creating the gateway Service' };
    }
    if (state.failedBootstrap && needsReplacement && argv.includes('--install')) {
      return { code: 1, stderr: 'pre-upgrade migration lacks a bootstrap prerequisite' };
    }
    return undefined;
  };
  const helmInstallReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes(helmImage) || !(argv.includes('--install') || argv.includes('--replace'))) {
      return undefined;
    }
    const failure = failBootstrap(argv);
    if (failure === undefined) {
      state.bootstrapped = true;
    }
    return failure;
  };
  const orphaned = (name: Teardown) => state.leftovers && teardown === name;
  const trialsNamespaceReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes('namespace') || !argv.includes('malm-trials')) {
      return undefined;
    }
    if (orphaned('orphaned builder')) {
      return { stdout: 'namespace/malm-builder' };
    }
    const trialsRemain = state.bootstrapLeftovers || orphaned('orphaned trials');
    return { stdout: trialsRemain ? 'namespace/malm-trials' : '' };
  };
  const controllerReply = (argv: string[]): Reply | undefined =>
    argv.includes('deployment') && argv.includes('--ignore-not-found')
      ? { stdout: state.bootstrapLeftovers ? 'deployment.apps/malm-controller' : '' }
      : undefined;
  const bootstrapResourcesReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes('serviceaccount/malm')) {
      return undefined;
    }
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
  };
  const gatewayServicesReply = (argv: string[]): Reply | undefined =>
    argv.includes('deployment,statefulset,service')
      ? {
          stdout: orphaned('orphaned Service') ? 'service/malm-model-gateway' : '',
        }
      : undefined;
  const gatewayServiceReply = (argv: string[]): Reply | undefined => {
    if (!argv.includes('malm-model-gateway')) {
      return undefined;
    }
    if (!state.bootstrapped) {
      return { code: 1, stderr: 'simulated Service not found' };
    }
    if (teardown === 'missing' && !state.interruptedBootstrap) {
      state.interruptedBootstrap = true;
      throw new Error(exitBeforeTlsPin);
    }
    return undefined;
  };
  const getReply = (argv: string[]): Reply | undefined =>
    argv.includes(kubectlImage) && argv.includes('get')
      ? (trialsNamespaceReply(argv) ??
        controllerReply(argv) ??
        bootstrapResourcesReply(argv) ??
        gatewayServicesReply(argv) ??
        gatewayServiceReply(argv))
      : undefined;
  const respond = gatewayRespond({ namespaceExists: true, secretExists: true });
  const reply = (argv: string[], calls: string[][]): Reply =>
    helmListReply(argv) ??
    helmUninstallReply(argv) ??
    helmInstallReply(argv) ??
    getReply(argv) ??
    (argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
      ? runningServer(argv)
      : respond(argv, calls));
  return { state, retriesFailedBootstrap, needsReplacement, reply };
};

type Scenario = {
  teardown: Teardown;
  release: ReturnType<typeof interruptedRelease>;
  calls: string[][];
  run: ReturnType<typeof runner>['run'];
  retry: () => Promise<unknown>;
};

const interruptReset = async ({ teardown, calls, run }: Scenario) => {
  const reset = serverReset({ yes: true, source }, { run });
  if (teardown === 'orphaned trials') {
    await expect(reset).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
    await expect(reset).rejects.toThrow('namespace/malm-trials');
    expect(calls.some((argv) => argv.includes('delete'))).toBe(false);
  } else {
    await expect(reset).rejects.toThrow(exitBeforeMarker);
  }
  expect(await readServerState()).toMatchObject({
    status: 'in_progress',
    controller_id: controllerId,
    trial_apparmor: 'local-unavailable',
  });
  calls.length = 0;
};

const retryFailsBeforeResuming = async ({ teardown, release, calls, retry }: Scenario) => {
  if (teardown === 'missing') {
    await expect(retry()).rejects.toThrow(exitBeforeTlsPin);
    return;
  }
  await expect(retry()).rejects.toMatchObject({ code: 'INSTALL_FAILED' });
  expect(release.state.bootstrapped).toBe(false);
  await expect(readServerState()).resolves.toMatchObject({ controller_id: controllerId });
  release.state.bootstrapLeftovers = true;
  const beforeRefusal = calls.length;
  await expect(retry()).rejects.toMatchObject({
    code: 'INSTALL_FAILED',
    details: { leftovers: 'namespace/malm-trials, deployment.apps/malm-controller' },
  });
  expect(
    calls.slice(beforeRefusal).some((argv) => argv.includes('/chart') || argv.includes('delete')),
  ).toBe(false);
  release.state.bootstrapLeftovers = false;
};

const retryResumesInstall = async (scenario: Scenario) => {
  const { release, calls, retry } = scenario;
  await retryFailsBeforeResuming(scenario);
  expect((await readServerState())?.model_gateway_address).toBeUndefined();
  await retry();
  expect(calls.filter((argv) => argv.includes(helmImage) && argv.includes('/chart'))).toStrictEqual(
    [
      helmCommand([...baseValues, ...gatewayValues, ...storedRevisionValues], {
        network: 'k3d-malm',
      }),
      helmCommand([...baseValues, ...gatewayValues, ...storedRevisionValues], {
        ...(release.needsReplacement ? { phase: 'replace' } : {}),
        network: 'k3d-malm',
      }),
      helmCommand([...baseValues, ...configuredValues, ...storedRevisionValues], {
        phase: 'upgrade',
        network: 'k3d-malm',
        controller: controllerValues(controllerId),
      }),
    ],
  );
  expect(await readServerState()).toMatchObject({ status: 'ready', controller_id: controllerId });
  expect(calls.some((argv) => argv.includes('uninstall'))).toBe(false);
  expect(calls.filter((argv) => argv.includes('delete'))).toStrictEqual([
    [...kubectlBase(), 'delete', 'secret', '--ignore-not-found', modelGatewayTlsSecretName],
  ]);
};

const leftoverResources: Partial<Record<Teardown, string>> = {
  'orphaned trials': 'namespace/malm-trials',
  'orphaned builder': 'namespace/malm-builder',
  'orphaned Service': 'service/malm-model-gateway',
};

const retryRefusesLeftovers = async ({ teardown, release, calls, retry }: Scenario) => {
  const refused = retry();
  await expect(refused).rejects.toMatchObject({
    code: teardown === 'missing gateway' ? 'MODEL_GATEWAY_QUERY_FAILED' : 'INSTALL_FAILED',
  });
  await expect(refused).rejects.toHaveProperty('hint', expect.stringContaining('malm server down'));
  expect(calls.some((argv) => argv.includes('upgrade') || argv.includes('delete'))).toBe(false);
  expect(await readServerState()).toMatchObject({
    controller_id: controllerId,
    trial_apparmor: 'local-unavailable',
  });
  const resource = leftoverResources[teardown];
  if (resource) {
    await expect(refused).rejects.toMatchObject({ details: { leftovers: resource } });
    await expect(refused).rejects.toThrow(resource);
    calls.length = 0;
    release.state.leftovers = false;
    await retry();
    expect(await readServerState()).toMatchObject({ status: 'ready', controller_id: controllerId });
  }
};

describe('model gateway interrupted reset', () => {
  test.each(teardowns)(
    'a keyed up after an interrupted reset handles %s release evidence',
    async (teardown) => {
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
      const release = interruptedRelease(teardown);
      const { calls, run } = runner(release.reply);
      const retry = () =>
        serverUp(
          { source },
          { run, imageTag: contentTag, portInUse: () => Promise.resolve(false), stdinIsTty: false },
        );
      const scenario = { teardown, release, calls, run, retry };

      await interruptReset(scenario);
      if (teardown === 'missing' || release.retriesFailedBootstrap) {
        await retryResumesInstall(scenario);
      } else {
        await retryRefusesLeftovers(scenario);
      }
      const firstHelmCall = calls.find((argv) => argv.includes(helmImage));
      expect(firstHelmCall).toContain('list');
      expect(firstHelmCall).toContain('--all');
    },
  );
});
