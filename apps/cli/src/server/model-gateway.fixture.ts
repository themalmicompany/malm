import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { kernelDisabled, trialApparmorWarning } from './apparmor.ts';
import { modelGatewayTlsSecretName } from './lifecycle.ts';
import {
  buildModelGatewayConfig,
  modelConfigRevision,
  modelConfigSecretName,
  type ModelGatewayConfig,
} from './model-gateway.ts';
import {
  apiImageRepository,
  computeImageRepository,
  controllerImageRepository,
  helmImage,
  k3dImage,
  kubectlImage,
  preparationBuilderRepository,
  pushToolImage,
} from './images.ts';
import { localRegistryAddress } from './pki.ts';
import { serverDirectory, serverKubeconfigPath, serverStatePath } from './state.ts';

/** The fake nodes report AppArmor turned off, so keyed installs warn with this text. */
export const disabledApparmorWarning = trialApparmorWarning(kernelDisabled);
import { nodeImageListing, registryCreateBinds } from './registry.fixture.ts';
import { removeCredentialProfile } from '../credentials/credentials.ts';

export const anthropicKey = 'sk-fake-anthropic-0000';
export const storedSigningKey = 'stored-signing-key-0123456789abcdef-xyz';
export const openaiKey = 'sk-fake-openai-1111';
export const deepseekKey = 'sk-fake-deepseek-2222';
export const clusterIp = '10.43.0.9';
const apiIp = '10.43.0.8';
export const dockerAddresses: Record<string, string> = {
  'k3d-malm-server-0': '172.18.0.2',
  'k3d-malm-agent-0': '172.18.0.3',
  'k3d-malm-agent-1': '172.18.0.5',
  'k3d-malm-registry': '172.18.0.4',
};
export const dockerIpFormat = '{{(index .NetworkSettings.Networks "k3d-malm").IPAddress}}';
export const memory = 8 * 1024 ** 3;
export const registryId = 'c'.repeat(64);
const imageId = `sha256:${'a'.repeat(64)}`;
export const contentTag = `sha-${'a'.repeat(12)}`;
const pushDigest = `sha256:${'d'.repeat(64)}`;
const builderContentImage = `${preparationBuilderRepository}:sha-${'1'.repeat(12)}`;
const runtimeSha256 = 'f'.repeat(64);
export const catalog = JSON.stringify({
  schema_version: 1,
  platform: 'linux/arm64',
  recipe_sha256: '1'.repeat(64),
  images: [
    {
      kind: 'agent',
      installations: ['claude@2.1.308'],
      reference: `malm-eval-runtime:${'2'.repeat(64)}`,
      image_id: `sha256:${'3'.repeat(64)}`,
      image_bytes: 4096,
      unpacked_bytes: 4096,
      archive: {
        key: `runtime-images/objects/${'4'.repeat(64)}.tar.gz`,
        bytes: 42,
        sha256: '4'.repeat(64),
      },
    },
  ],
});
export const catalogSha256 = createHash('sha256').update(catalog).digest('hex');
export const keylessControllerImages = {
  controller: `${localRegistryAddress}/${controllerImageRepository}@${pushDigest}`,
  compute: `${localRegistryAddress}/${computeImageRepository}@${pushDigest}`,
  builder: `${localRegistryAddress}/${preparationBuilderRepository}@${pushDigest}`,
  runtime_sha256: runtimeSha256,
};
export const controllerImages = {
  ...keylessControllerImages,
  runtime_catalog_sha256: catalogSha256,
};
const kubeconfig = [
  'apiVersion: v1',
  'clusters:',
  '- cluster:',
  '    certificate-authority-data: ZmFrZQ==',
  '    server: https://0.0.0.0:6445',
  '  name: k3d-malm',
  'contexts:',
  '- context:',
  '    cluster: k3d-malm',
  '    user: admin@k3d-malm',
  '  name: k3d-malm',
  'current-context: k3d-malm',
  'kind: Config',
  'users:',
  '- name: admin@k3d-malm',
  '  user:',
  '    client-certificate-data: ZmFrZQ==',
  '',
].join('\n');

type ProcessResult = { code: number; stdout: string; stderr: string };

export const response = (value: {
  code?: number;
  stdout?: string;
  stderr?: string;
}): ProcessResult => ({
  code: value.code ?? 0,
  stdout: value.stdout ?? '',
  stderr: value.stderr ?? '',
});

/** Records argv and the stdin each call was given, so leaks can be checked. */
export const runner = (
  respond: (
    argv: string[],
    calls: string[][],
  ) => { code?: number; stdout?: string; stderr?: string },
) => {
  const calls: string[][] = [];
  const inputs: Array<string | undefined> = [];
  const run = async (argv: string[], options: { input?: string } = {}) => {
    calls.push(argv);
    inputs.push(options.input);
    const result = response(respond(argv, calls));
    const bundle =
      argv[0] === 'bash' && argv[1]?.endsWith('/build-local-runtime.sh') ? argv[2] : undefined;
    if (bundle && result.code === 0) {
      await mkdir(bundle, { recursive: true });
      await writeFile(join(bundle, 'runtime-images.json'), catalog);
      await writeFile(join(bundle, 'runtime-tool.iid'), imageId);
    }
    // Only the controller build writes the artifact; the builder build reads it.
    const artifactIndex = argv.indexOf('--artifact-dir');
    const artifactDir =
      argv[0] === 'bash' && argv[1]?.endsWith('/build-controller-image.sh') && artifactIndex !== -1
        ? argv[artifactIndex + 1]
        : undefined;
    if (artifactDir && result.code === 0) {
      await cp(join(source, '.local/eval-artifact'), join(artifactDir, '.local/eval-artifact'), {
        recursive: true,
      });
      if (argv.includes('--runtime-images')) {
        const sealed = join(
          artifactDir,
          '.local/eval-artifact/dist/eval-runtime/preparation/runtime/runtime-images.json',
        );
        await mkdir(dirname(sealed), { recursive: true });
        await writeFile(sealed, catalog);
      }
    }
    return result;
  };
  return { calls, inputs, run };
};

export const kubectlBase = (
  options: {
    stdin?: boolean;
    network?: string;
    kubeconfig?: string;
    context?: string;
  } = {},
) => [
  'docker',
  'run',
  '--rm',
  ...(options.stdin ? ['-i'] : []),
  '--network',
  options.network ?? 'k3d-malm',
  '--volume',
  `${options.kubeconfig ?? serverKubeconfigPath()}:/kubeconfig:ro`,
  kubectlImage,
  '--kubeconfig',
  '/kubeconfig',
  '--context',
  options.context ?? 'k3d-malm',
  '--namespace',
  'malm',
];

export const helmCommand = (
  values: string[],
  options: { phase?: 'replace' | 'upgrade'; network?: string; controller?: string[] } = {},
) => [
  'docker',
  'run',
  '--rm',
  ...(options.network === undefined ? [] : ['--network', options.network]),
  '--volume',
  `${serverKubeconfigPath()}:/kubeconfig:ro`,
  '--volume',
  `${join(serverDirectory(), 'chart')}:/chart:ro`,
  helmImage,
  ...(options.phase === 'replace' ? ['install', '--replace'] : ['upgrade']),
  ...(options.phase === undefined ? ['--install'] : []),
  'malm',
  '/chart',
  '--namespace',
  'malm',
  ...(options.phase === 'upgrade' ? [] : ['--create-namespace']),
  '--kubeconfig',
  '/kubeconfig',
  '--kube-context',
  'k3d-malm',
  ...values,
  // Every local `malm server up` install enables CLI-owned plan Secrets.
  '--set',
  'api.localPlanSecrets=true',
  '--set-json',
  'api.executionModels=[]',
  ...(options.controller ?? []),
  '--wait',
  '--wait-for-jobs',
  '--timeout',
  '10m',
];

export const baseValues = [
  '--set',
  `image.repository=${apiImageRepository}`,
  '--set',
  `image.tag=${contentTag}`,
  '--set',
  'postgresql.image.repository=mirror.gcr.io/library/postgres',
  '--set',
  'redis.image.repository=mirror.gcr.io/library/redis',
  '--set',
  'api.service.type=NodePort',
  '--set',
  'api.service.nodePort=31300',
  '--set',
  'api.publicOrigin=http://127.0.0.1:3100',
  '--set',
  'api.connectionOauthRedirectUri=http://127.0.0.1:3100/v1/connections/oauth/callback',
  '--set',
  'connections.existingSecret=malm-connections',
];

/** What a re-run adds: the revision of the default stored config, which the gateway pod template carries. */
export const storedRevisionValues = [
  '--set',
  `modelGateway.podAnnotations.malm\\.io/model-config-revision=${modelConfigRevision({ signingKey: storedSigningKey, providers: buildModelGatewayConfig({ anthropic: anthropicKey }).providers })}`,
];

export const gatewayValues = [
  '--set',
  'modelGateway.enabled=true',
  '--set',
  `modelGateway.modelConfig.existingSecret=${modelConfigSecretName}`,
  '--set',
  'controller.model.ca.existingSecret=malm-model-gateway-tls',
];

export const configuredValues = [
  ...gatewayValues,
  '--set',
  `controller.model.baseUrl=https://${clusterIp}:3110`,
  '--set',
  `modelGateway.tls.ipAddresses[0]=${clusterIp}`,
  '--set',
  `modelGateway.podAnnotations.malm\\.io/gateway-address=${clusterIp}`,
];

export const controllerValues = (
  id: string | undefined,
  models: string[] = ['claude-sonnet-5-5'],
  reviewModels: string[] = models,
) =>
  [
    'controller.enabled=true',
    'controller.localInstall=true',
    'controller.admissionEnabled=true',
    'controller.trialApparmor=local-unavailable',
    `controller.id=${id ?? ''}`,
    `controller.image.repository=${localRegistryAddress}/${controllerImageRepository}`,
    `controller.image.digest=${pushDigest}`,
    `controller.computeImage=${controllerImages.compute}`,
    `controller.runtimeSha256=${runtimeSha256}`,
    `preparation.builder.image=${controllerImages.builder}`,
    'preparation.pods.enabled=true',
    'preparation.networkPolicy.apiServerEndpoints[0].cidr=172.18.0.2/32',
    'preparation.networkPolicy.apiServerEndpoints[0].port=6443',
    'preparation.networkPolicy.dnsEndpoints[0].cidr=10.42.0.2/32',
    'preparation.networkPolicy.dnsEndpoints[0].port=53',
    'preparation.networkPolicy.dnsEndpoints[1].cidr=10.42.1.2/32',
    'preparation.networkPolicy.dnsEndpoints[1].port=53',
    `controller.registry.endpoint=https://${localRegistryAddress}`,
    'controller.registry.caSecret.name=malm-registry-ca',
    'controller.registry.clientSecret.name=malm-registry-push',
    'controller.networkPolicy.apiServerEndpoints[0].cidr=172.18.0.2/32',
    'controller.networkPolicy.apiServerEndpoints[0].port=6443',
    'controller.protectedAddresses[0]=172.18.0.2',
    'controller.protectedAddresses[1]=172.18.0.3',
    'controller.protectedAddresses[2]=172.18.0.5',
    'controller.protectedAddresses[3]=172.18.0.4',
    `controller.protectedAddresses[4]=${apiIp}`,
    `controller.protectedAddresses[5]=${clusterIp}`,
    'controller.nodeProxyAccess.enabled=true',
    'trials.storageClass.create=true',
  ]
    .flatMap((value) => ['--set', value])
    .concat([
      '--set-json',
      `api.executionModels=${JSON.stringify(models)}`,
      '--set-json',
      `api.reviewModels=${JSON.stringify(reviewModels)}`,
    ]);

let home: string;
export let source: string;

const createSource = async (root: string): Promise<string> => {
  const directory = join(root, 'checkout');
  await mkdir(join(directory, 'charts/malm'), { recursive: true });
  await mkdir(join(directory, 'apps/api'), { recursive: true });
  await mkdir(join(directory, '.local/eval-artifact'), { recursive: true });
  await writeFile(join(directory, 'charts/malm/Chart.yaml'), 'apiVersion: v2\nname: malm\n');
  await writeFile(join(directory, 'apps/api/Dockerfile'), 'FROM scratch\n');
  await writeFile(
    join(directory, '.local/eval-artifact/build-manifest.sha256'),
    `${runtimeSha256}\n`,
  );
  for (const path of [
    'apps/api/scripts/build-local-artifacts.sh',
    'apps/api/scripts/build-local-runtime.sh',
    'apps/api/scripts/local-artifacts.Dockerfile',
    'infra/images/local-runtime-images.ts',
    'infra/images/runtime-images.ts',
    'infra/images/runtime_images.py',
    'infra/images/publish-local-runtime-images.py',
  ]) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), '');
  }
  const nodeDockerfile = join(directory, 'infra/kubernetes/trials/local-k3s-apparmor.Dockerfile');
  await mkdir(dirname(nodeDockerfile), { recursive: true });
  await writeFile(nodeDockerfile, 'FROM scratch\n');
  return directory;
};

export const seedState = async (overrides: Record<string, unknown>) => {
  await mkdir(dirname(serverStatePath()), { recursive: true, mode: 0o700 });
  await writeFile(
    serverStatePath(),
    `${JSON.stringify(
      {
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
        ...overrides,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
};

export const seedKubeconfig = async () => {
  await mkdir(dirname(serverKubeconfigPath()), { recursive: true, mode: 0o700 });
  await writeFile(serverKubeconfigPath(), kubeconfig, { mode: 0o600 });
};

export const runningServer = (argv: string[]) => {
  if (argv[0] === 'docker' && argv[1] === 'network' && argv[2] === 'inspect') {
    return { stdout: 'k3d|0' };
  }
  if (argv[0] === 'docker' && argv[1] === 'inspect') {
    if (argv[3] === '{{.Id}}') {
      return { stdout: registryId };
    }
    return argv[3]?.startsWith('{{.State.Status}}')
      ? { stdout: 'running' }
      : { stdout: 'malm-cli' };
  }
  const listing = nodeImageListing(argv);
  return listing === undefined ? {} : { stdout: listing };
};

export const helmReleaseList = (status: string) => ({
  stdout: JSON.stringify([{ name: 'malm', namespace: 'malm', revision: '2', status }]),
});

/** Collect what the command writes, so a leak test can inspect stdout and stderr. */
export const captureOutput =
  (sink: string[]) =>
  (chunk: string | Uint8Array): boolean => {
    sink.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };

/**
 * A fresh k3d run with the gateway: no namespace or Secret exists yet, and the
 * gateway Service reports `10.43.0.9` after the first install phase.
 */
export const gatewayRespond =
  (
    options: {
      namespaceExists?: boolean;
      secretExists?: boolean;
      /** What the existing config Secret holds; defaults to the Anthropic key alone. */
      storedConfig?: ModelGatewayConfig;
      createFailure?: string;
      /** Defaults to true: the chart's TLS Secret carries this release's labels. */
      tlsSecretOwned?: boolean;
      tlsSecretExists?: boolean;
    } = {},
  ) =>
  (argv: string[], calls: string[][]) => {
    const command = argv.join(' ');
    if (command === 'docker info --format {{.MemTotal}}') {
      return { stdout: `${String(memory)}\n` };
    }
    if (argv[0] === 'bash' && argv[1]?.endsWith('/build-preparation-builder.sh')) {
      return { stdout: `${builderContentImage}\n` };
    }
    if (argv[0] === 'docker' && argv[1] === 'image' && argv[2] === 'inspect') {
      return { stdout: `${imageId}\n` };
    }
    if (argv[0] === 'docker' && argv[1] === 'inspect') {
      if (argv[3] === dockerIpFormat) {
        return { stdout: `${dockerAddresses[argv.at(-1) ?? ''] ?? ''}\n` };
      }
      return argv[3] === '{"id":{{json .Id}},"binds":{{json .HostConfig.Binds}}}'
        ? { stdout: JSON.stringify({ id: registryId, binds: registryCreateBinds(calls) }) }
        : {
            code: 1,
            stderr: `Error response from daemon: No such container: ${argv.at(-1) ?? ''}`,
          };
    }
    const listing = nodeImageListing(argv);
    if (listing !== undefined) {
      return { stdout: listing };
    }
    if (argv[0] === 'docker' && argv[1] === 'exec') {
      return { stdout: 'N\n' };
    }
    if (argv.includes(k3dImage) && argv.includes('kubeconfig')) {
      return { stdout: kubeconfig };
    }
    if (argv.includes(pushToolImage)) {
      return { stdout: `${pushDigest}\n` };
    }
    if (argv.includes(helmImage) && argv.includes('list')) {
      return helmReleaseList('deployed');
    }
    if (argv.includes(kubectlImage)) {
      if (argv.includes('get') && argv.includes('namespace')) {
        return { stdout: options.namespaceExists ? 'namespace/malm' : '' };
      }
      if (argv.includes('get') && argv.includes('secret') && argv.includes('--selector')) {
        return {
          stdout: options.tlsSecretOwned === false ? '' : `secret/${modelGatewayTlsSecretName}\n`,
        };
      }
      if (argv.includes('get') && argv.includes('secret')) {
        if (argv.includes(modelConfigSecretName)) {
          if (!argv.includes('--ignore-not-found')) {
            const stored = options.storedConfig ?? {
              signingKey: storedSigningKey,
              providers: buildModelGatewayConfig({ anthropic: anthropicKey }).providers,
            };
            return { stdout: Buffer.from(JSON.stringify(stored)).toString('base64') };
          }
          return { stdout: options.secretExists ? `secret/${modelConfigSecretName}\n` : '' };
        }
        if (argv.includes(modelGatewayTlsSecretName)) {
          return {
            stdout:
              options.tlsSecretExists === false ? '' : `secret/${modelGatewayTlsSecretName}\n`,
          };
        }
      }
      if (argv.includes('get') && argv.includes('service')) {
        return { stdout: `${argv.includes('malm-api') ? apiIp : clusterIp}\n` };
      }
      if (argv.includes('get') && argv.includes('endpointslices.discovery.k8s.io')) {
        return { stdout: '10.42.1.2 10.42.0.2 ' };
      }
      if (argv.includes('create') && argv.includes('-f') && options.createFailure !== undefined) {
        return { code: 1, stderr: options.createFailure };
      }
      return {};
    }
    return {};
  };

/** Registers the per-test home, environment and mock reset the gateway suites share. */
export const useGatewayEnvironment = () => {
  beforeEach(async () => {
    vi.mocked(removeCredentialProfile).mockReset();
    vi.mocked(removeCredentialProfile).mockResolvedValue(false);
    home = await mkdtemp(join(tmpdir(), 'malm-gateway-home-'));
    source = await createSource(home);
    vi.stubEnv('MALM_HOME', join(home, 'state'));
    vi.stubEnv('MALM_API_ORIGIN', undefined);
    vi.stubEnv('DOCKER_HOST', undefined);
    vi.stubEnv('KUBECONFIG', undefined);
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    vi.stubEnv('OPENAI_API_KEY', undefined);
    vi.stubEnv('DEEPSEEK_API_KEY', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
};
