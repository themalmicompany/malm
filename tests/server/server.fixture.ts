import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import {
  apiImageRepository,
  computeBuildImage,
  computeImageRepository,
  controllerBuildImage,
  controllerImageRepository,
  helmImage,
  k3dImage,
  k3sImage,
  kubectlImage,
  preparationBuilderRepository,
  pushToolImage,
} from '../../apps/cli/src/server/images.ts';
import {
  serverDirectory,
  serverKubeconfigPath,
  serverStatePath,
} from '../../apps/cli/src/server/state.ts';
import { localRegistryAddress, registryPkiPaths } from '../../apps/cli/src/server/pki.ts';
import {
  nodeImageListing,
  registryCreateBinds,
} from '../../apps/cli/src/server/registry.fixture.ts';

import {
  listCredentialProfiles,
  removeCredentialProfile,
} from '../../apps/cli/src/credentials/credentials.ts';

export const kubeconfig = [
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
export const adminLink = 'http://127.0.0.1:3100/set-password?token=private-fixture-token';
export const adminLine = JSON.stringify({
  command: 'create-admin',
  user: { id: 'user_fixture', email: 'admin@example.com' },
  setPasswordUrl: adminLink,
});
export const memory = 8 * 1024 ** 3;
const dockerSocket = '/var/run/docker.sock';
export const registryId = 'c'.repeat(64);
export const replacementRegistryId = 'b'.repeat(64);
export const registrySnapshotFormat = '{"id":{{json .Id}},"binds":{{json .HostConfig.Binds}}}';
export const imageId = `sha256:${'a'.repeat(64)}`;
export const contentTag = `sha-${'a'.repeat(12)}`;
export const contentImage = `${apiImageRepository}:${contentTag}`;
const controllerImageId = `sha256:${'b'.repeat(64)}`;
export const controllerContentTag = `sha-${'b'.repeat(12)}`;
export const controllerContentImage = `${controllerImageRepository}:${controllerContentTag}`;
const computeImageId = `sha256:${'c'.repeat(64)}`;
export const computeContentTag = `sha-${'c'.repeat(12)}`;
export const computeContentImage = `${computeImageRepository}:${computeContentTag}`;
export const runtimeSha256 = 'f'.repeat(64);
export const builderContentTag = `sha-${'1'.repeat(12)}`;
export const builderContentImage = `${preparationBuilderRepository}:${builderContentTag}`;
export const controllerDigest = `sha256:${'d'.repeat(64)}`;
const computeDigest = `sha256:${'e'.repeat(64)}`;
export const builderDigest = `sha256:${'2'.repeat(64)}`;
export const controllerDigestReference = `${localRegistryAddress}/${controllerImageRepository}@${controllerDigest}`;
export const computeDigestReference = `${localRegistryAddress}/${computeImageRepository}@${computeDigest}`;
export const builderDigestReference = `${localRegistryAddress}/${preparationBuilderRepository}@${builderDigest}`;

export const response = (value: { code?: number; stdout?: string; stderr?: string }) => ({
  code: value.code ?? 0,
  stdout: value.stdout ?? '',
  stderr: value.stderr ?? '',
});

export const mockControllerArtifact = async (argv: string[], code: number) => {
  // Only the controller build writes the artifact; the builder build reads it.
  const artifactIndex = argv.indexOf('--artifact-dir');
  const artifactDir =
    argv[0] === 'bash' && argv[1]?.endsWith('/build-controller-image.sh') && artifactIndex !== -1
      ? argv[artifactIndex + 1]
      : undefined;
  if (artifactDir && code === 0) {
    await cp(join(source, '.local/eval-artifact'), join(artifactDir, '.local/eval-artifact'), {
      recursive: true,
    });
  }
};

export const runner = (
  respond: (
    argv: string[],
    calls: string[][],
  ) => {
    code?: number;
    stdout?: string;
    stderr?: string;
  } = () => ({}),
) => {
  const calls: string[][] = [];
  const inputs: Array<string | undefined> = [];
  const run = async (argv: string[], options: { input?: string } = {}) => {
    calls.push(argv);
    inputs.push(options.input);
    const result = response(respond(argv, calls));
    await mockControllerArtifact(argv, result.code);
    return result;
  };
  return { calls, inputs, run };
};

/** The node health inspections `up` runs on an existing cluster, in node order. */
export const nodeHealthChecks = () =>
  ['k3d-malm-server-0', 'k3d-malm-agent-0', 'k3d-malm-agent-1'].map((node) =>
    inspectContainer(
      node,
      '{{.State.Status}} {{.State.Restarting}} {{.RestartCount}} {{index .Config.Labels "k3d.node.staticIP"}}',
    ),
  );
export const inspectContainer = (name: string, format = '{{.State.Status}}') => [
  'docker',
  'inspect',
  '--format',
  format,
  '--type=container',
  name,
];

export const absentContainer = (argv: string[]) =>
  argv[1] === 'network' && argv[2] === 'inspect'
    ? { code: 1, stderr: `Error response from daemon: network ${argv.at(-1) ?? ''} not found` }
    : argv[1] === 'inspect'
      ? { code: 1, stderr: `Error response from daemon: No such container: ${argv.at(-1) ?? ''}` }
      : {};

export const registrySnapshot = (id: string, binds: string[] | null) => ({
  stdout: JSON.stringify({ id, binds }),
});

export const defaultRespond = (argv: string[], calls: string[][] = []) => {
  const command = argv.join(' ');
  if (command === 'docker info --format {{.MemTotal}}') {
    return { stdout: `${String(memory)}\n` };
  }
  if (argv[0] === 'bash' && argv[1]?.endsWith('/build-preparation-builder.sh')) {
    return { stdout: `${builderContentImage}\n` };
  }
  if (argv[0] === 'docker' && argv[1] === 'network' && argv[2] === 'inspect') {
    return {
      code: 1,
      stderr: `Error response from daemon: network ${argv.at(-1) ?? ''} not found`,
    };
  }
  if (argv[0] === 'docker' && argv[1] === 'image' && argv[2] === 'inspect') {
    if (argv.at(-1) === controllerBuildImage) {
      return { stdout: `${controllerImageId}\n` };
    }
    if (argv.at(-1) === computeBuildImage) {
      return { stdout: `${computeImageId}\n` };
    }
    return { stdout: `${imageId}\n` };
  }
  if (argv[0] === 'docker' && argv[1] === 'inspect') {
    return argv[3] === registrySnapshotFormat
      ? registrySnapshot(registryId, registryCreateBinds(calls))
      : absentContainer(argv);
  }
  const listing = nodeImageListing(argv);
  if (listing !== undefined) {
    return { stdout: listing };
  }
  if (argv.includes(k3dImage) && argv.includes('kubeconfig')) {
    return { stdout: kubeconfig };
  }
  if (argv.includes(pushToolImage)) {
    // The push tool writes the pushed manifest digest to stdout.
    const destination = argv.at(-1) ?? '';
    if (destination.includes(computeImageRepository)) {
      return { stdout: `${computeDigest}\n` };
    }
    if (destination.includes(preparationBuilderRepository)) {
      return { stdout: `${builderDigest}\n` };
    }
    return { stdout: `${controllerDigest}\n` };
  }
  if (argv.includes(kubectlImage)) {
    // The registry PKI checks for the namespace before its apply; answer that
    // lookup honestly and keep the admin line for the exec step.
    if (argv.includes('get') && argv.includes('namespace')) {
      return { stdout: '' };
    }
    // No connection keys Secret exists unless a test seeds one.
    if (argv.includes('get') && argv.includes('secret')) {
      return { stdout: '' };
    }
    return { stdout: `${adminLine}\n` };
  }
  return {};
};

/** A key file the API accepts, stored in the Secret a recorded cluster already has. */
const storedConnectionKeyFile = JSON.stringify({ active: 'test', keys: { test: 'ab'.repeat(32) } });
const storedConnectionSecret = {
  stdout: `${JSON.stringify({
    data: { 'connection-keys.json': Buffer.from(storedConnectionKeyFile).toString('base64') },
  })}\n`,
};

/** A started local server: both containers exist and the server carries our label. */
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
  // A recorded cluster already has the namespace the PKI is applied into, and
  // the connection keys Secret a previous run created.
  if (argv.includes(kubectlImage) && argv.includes('get') && argv.includes('namespace')) {
    return { stdout: 'namespace/malm\n' };
  }
  if (argv.includes(kubectlImage) && argv.includes('get') && argv.includes('secret')) {
    return storedConnectionSecret;
  }
  return defaultRespond(argv);
};

export let home: string;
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
  return directory;
};

export const seedState = async (
  port = 3100,
  status: 'in_progress' | 'ready' = 'ready',
  admin: { email: string; name: string; org: string; slug?: string } | null = {
    email: 'admin@example.com',
    name: 'Ada Admin',
    org: 'Acme',
  },
  imageTag: string | null = contentTag,
) => {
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
        status,
        port,
        origin: `http://127.0.0.1:${String(port)}`,
        profile: 'local',
        ...(imageTag === null ? {} : { image_tag: imageTag }),
        ...(admin ? { admin } : {}),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
};

export const seedKubeconfig = async () => {
  await writeFile(serverKubeconfigPath(), kubeconfig, { mode: 0o600 });
};

export const k3dCommand = (args: string[], socket = dockerSocket, mounts: string[] = []) => [
  'docker',
  'run',
  '--rm',
  '--volume',
  `${socket}:/var/run/docker.sock`,
  ...mounts.flatMap((mount) => ['--volume', mount]),
  k3dImage,
  ...args,
];

/** The PKI files this run's registry create and cluster create mount. */
export const pkiPaths = () => registryPkiPaths();

/**
 * The registry's own config and server certificate. The CA key, the push
 * certificate and the pull certificate are never part of these arguments.
 */
const registryCreateArgs = () => [
  'registry',
  'create',
  'malm-registry',
  '--port',
  '127.0.0.1:5001',
  '--volume',
  `${pkiPaths().config}:/etc/docker/registry/config.yml:ro`,
  '--volume',
  `${pkiPaths().ca}:/certs/ca.crt:ro`,
  '--volume',
  `${pkiPaths().certificate}:/certs/registry.crt:ro`,
  '--volume',
  `${pkiPaths().key}:/certs/registry.key:ro`,
];

export const registryCreate = (socket = dockerSocket) => {
  const marker: unknown = expect.stringMatching(/:\/malm-registry-create-[\da-f-]{36}:ro$/u);
  return [...k3dCommand(registryCreateArgs(), socket), '--volume', marker];
};

/** The CA and pull certificate every node needs, and nothing else. */
const nodeRegistryVolumes = () => [
  `${pkiPaths().ca}:/etc/malm-registry/ca.crt:ro@server:0;agent:0;agent:1`,
  `${pkiPaths().pullCertificate}:/etc/malm-registry/pull.crt:ro@server:0;agent:0;agent:1`,
  `${pkiPaths().pullKey}:/etc/malm-registry/pull.key:ro@server:0;agent:0;agent:1`,
];

const clusterCreateArgs = () => [
  'cluster',
  'create',
  'malm',
  '--agents',
  '2',
  '--no-lb',
  '--subnet',
  'auto',
  '--kubeconfig-update-default=false',
  '--wait',
  '--api-port',
  '127.0.0.1:6445',
  '--port',
  '127.0.0.1:3100:31300@server:0:direct',
  '--registry-config',
  '/registries.yaml',
  '--registry-use',
  'k3d-malm-registry:5000',
  ...nodeRegistryVolumes().flatMap((mount) => ['--volume', mount]),
  '--runtime-label',
  'malm.io/owner=malm-cli@server:0;agent:0;agent:1',
  '--image',
  k3sImage,
  '--k3s-arg',
  '--disable=traefik,metrics-server,servicelb@server:0',
  '--k3s-arg',
  '--tls-san=k3d-malm-server-0@server:0',
  '--k3s-node-label',
  'malm.io/compute=true@agent:0',
  '--k3s-node-label',
  'malm.io/trial-profile=split-v1@agent:0',
  '--k3s-node-label',
  'malm.io/child-pids=192@agent:0',
  '--k3s-arg',
  '--node-taint=malm.io/child-pids=192:NoSchedule@agent:0',
  '--k3s-arg',
  '--kubelet-arg=pod-max-pids=192@agent:0',
  '--k3s-node-label',
  'malm.io/child-pids=128@agent:1',
  '--k3s-arg',
  '--node-taint=malm.io/child-pids=128:NoSchedule@agent:1',
  '--k3s-arg',
  '--kubelet-arg=pod-max-pids=128@agent:1',
];

export const clusterCreate = () =>
  k3dCommand(clusterCreateArgs(), dockerSocket, [`${pkiPaths().registries}:/registries.yaml:ro`]);

/** The controller image script the CLI runs from the checkout. */
export const controllerBuildCommand = (directory: string) => [
  'bash',
  join(source, 'apps/api/scripts/build-controller-image.sh'),
  '--image',
  controllerBuildImage,
  '--no-runtime-images',
  '--artifact-dir',
  directory,
];

/** The compute image, built from the artifact the controller script writes. */
export const computeBuildCommand = (directory: string) => [
  'docker',
  'build',
  '--build-arg',
  `MALM_EVAL_RELEASE_SHA256=${runtimeSha256}`,
  '--file',
  join(source, 'infra/kubernetes/trials/runtime/Dockerfile'),
  '--tag',
  computeBuildImage,
  join(directory, '.local/eval-artifact'),
];

export const imageArchive = (name: string) => join(serverDirectory(), 'images', `${name}.tar`);

/** One mTLS push from a saved archive; only mounts carry the certificate paths. */
export const pushCommand = (archive: string, reference: string) => {
  const paths = pkiPaths();
  return [
    'docker',
    'run',
    '--rm',
    '--network',
    'k3d-malm',
    '--volume',
    `${archive}:/image.tar:ro`,
    '--volume',
    `${paths.ca}:/etc/malm-push/ca.crt:ro`,
    '--volume',
    `${paths.pushCertificate}:/etc/malm-push/client.cert:ro`,
    '--volume',
    `${paths.pushKey}:/etc/malm-push/client.key:ro`,
    pushToolImage,
    'copy',
    '--quiet',
    '--dest-cert-dir',
    '/etc/malm-push',
    '--dest-tls-verify=true',
    '--digestfile',
    '/dev/stdout',
    'docker-archive:/image.tar',
    `docker://${localRegistryAddress}/${reference}`,
  ];
};

export const helmCommand = () => [
  'docker',
  'run',
  '--rm',
  '--network',
  'k3d-malm',
  '--volume',
  `${serverKubeconfigPath()}:/kubeconfig:ro`,
  '--volume',
  `${join(serverDirectory(), 'chart')}:/chart:ro`,
  helmImage,
  'upgrade',
  '--install',
  'malm',
  '/chart',
  '--namespace',
  'malm',
  '--create-namespace',
  '--kubeconfig',
  '/kubeconfig',
  '--kube-context',
  'k3d-malm',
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
  '--set',
  'api.localPlanSecrets=true',
  '--set-json',
  'api.executionModels=[]',
  '--wait',
  '--wait-for-jobs',
  '--timeout',
  '10m',
];

export const kubectlBase = (namespace = 'malm') => [
  'docker',
  'run',
  '--rm',
  '--network',
  'k3d-malm',
  '--volume',
  `${serverKubeconfigPath()}:/kubeconfig:ro`,
  kubectlImage,
  '--kubeconfig',
  '/kubeconfig',
  '--context',
  'k3d-malm',
  '--namespace',
  namespace,
];

/** The same base with kubectl's stdin attached, for a manifest piped in. */
export const kubectlStdinBase = (namespace = 'malm') => {
  const base = kubectlBase(namespace);
  return [...base.slice(0, 3), '-i', ...base.slice(3)];
};

/** Logs run with `--init` and a deterministic name so a leaked container is findable. */
export const logsKubectlBase = (namespace = 'malm') => [
  'docker',
  'run',
  '--rm',
  '--init',
  '--name',
  `malm-logs-${String(process.pid)}`,
  '--network',
  'k3d-malm',
  '--volume',
  `${serverKubeconfigPath()}:/kubeconfig:ro`,
  kubectlImage,
  '--kubeconfig',
  '/kubeconfig',
  '--context',
  'k3d-malm',
  '--namespace',
  namespace,
];

export const helmBase = () => [
  'docker',
  'run',
  '--rm',
  '--network',
  'k3d-malm',
  '--volume',
  `${serverKubeconfigPath()}:/kubeconfig:ro`,
  helmImage,
  '--kubeconfig',
  '/kubeconfig',
  '--kube-context',
  'k3d-malm',
];

export const kubectlCommand = () => [
  ...kubectlBase(),
  'exec',
  'deploy/malm-api',
  '--',
  'node',
  'dist/auth/built-in/admin.js',
  'create-admin',
  '--email',
  'admin@example.com',
  '--name',
  'Ada Admin',
  '--org',
  'Acme',
];

export const serverInspection = inspectContainer('k3d-malm-server-0');
export const serverOwnership = inspectContainer(
  'k3d-malm-server-0',
  '{{index .Config.Labels "malm.io/owner"}}',
);
export const agentInspection = inspectContainer('k3d-malm-agent-0');
export const agentOwnership = inspectContainer(
  'k3d-malm-agent-0',
  '{{index .Config.Labels "malm.io/owner"}}',
);
export const preparationAgentInspection = inspectContainer('k3d-malm-agent-1');
export const preparationAgentOwnership = inspectContainer(
  'k3d-malm-agent-1',
  '{{index .Config.Labels "malm.io/owner"}}',
);
export const ownedNodeInspections = [
  serverInspection,
  serverOwnership,
  agentInspection,
  agentOwnership,
  preparationAgentInspection,
  preparationAgentOwnership,
];
export const registryInspection = inspectContainer('k3d-malm-registry', '{{.Id}}');
export const networkInspection = [
  'docker',
  'network',
  'inspect',
  '--format',
  '{{with .Labels}}{{index . "app"}}{{end}}|{{len .Containers}}',
  'k3d-malm',
];
export const networkRemoval = ['docker', 'network', 'rm', 'k3d-malm'];
export const networkSnapshot = (app: string, containers: number) => ({
  stdout: `${app}|${String(containers)}`,
});
/** Registers the per-test home, environment and mock reset the server suites share. */
export const useServerEnvironment = () => {
  beforeEach(async () => {
    vi.mocked(removeCredentialProfile).mockReset();
    vi.mocked(removeCredentialProfile).mockResolvedValue(false);
    vi.mocked(listCredentialProfiles).mockReset();
    vi.mocked(listCredentialProfiles).mockResolvedValue([]);
    home = await mkdtemp(join(tmpdir(), 'malm-server-home-'));
    source = await createSource(home);
    vi.stubEnv('MALM_HOME', join(home, 'state'));
    vi.stubEnv('MALM_API_ORIGIN', undefined);
    vi.stubEnv('DOCKER_HOST', undefined);
    vi.stubEnv('KUBECONFIG', undefined);
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    vi.stubEnv('OPENAI_API_KEY', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
};
