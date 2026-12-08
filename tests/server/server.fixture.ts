import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import {
  apiImageRepository,
  computeBuildImage,
  computeImageRepository,
  controllerBuildImage,
  controllerImageRepository,
  helmImage,
  k3dImage,
  kubectlImage,
  preparationBuilderRepository,
  pushToolImage,
} from '../../apps/cli/src/server/images.ts';
import {
  serverDirectory,
  serverKubeconfigPath,
  serverStatePath,
} from '../../apps/cli/src/server/state.ts';
import { localRegistryAddress } from '../../apps/cli/src/server/pki.ts';
import {
  nodeImageListing,
  registryCreateBinds,
} from '../../apps/cli/src/server/registry.fixture.ts';
import { inspectContainer } from './server-commands.fixture.ts';

import {
  listCredentialProfiles,
  removeCredentialProfile,
} from '../../apps/cli/src/credentials/credentials.ts';

export * from './server-commands.fixture.ts';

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
export const adminLine = JSON.stringify({
  command: 'create-admin',
  user: { id: 'user_fixture', email: 'admin@malm.local' },
  organization: { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', name: 'Malm', slug: 'malm' },
  membership: { role: 'owner' },
  passwordSet: true,
});
export const memory = 8 * 1024 ** 3;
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

export const absentContainer = (argv: string[]) =>
  argv[1] === 'network' && argv[2] === 'inspect'
    ? { code: 1, stderr: `Error response from daemon: network ${argv.at(-1) ?? ''} not found` }
    : argv[1] === 'inspect'
      ? { code: 1, stderr: `Error response from daemon: No such container: ${argv.at(-1) ?? ''}` }
      : {};

export const registrySnapshot = (id: string, binds: string[] | null) => ({
  stdout: JSON.stringify({ id, binds }),
});

export type Reply = { code?: number; stdout?: string; stderr?: string };
type Rule = (argv: string[], calls: string[][]) => Reply | undefined;

const lastArgument = (argv: string[]) => argv.at(-1) ?? '';
export const dockerVerb = (argv: string[], ...words: string[]) =>
  argv[0] === 'docker' && words.every((word, index) => argv[index + 1] === word);

const imageInspectReply = (argv: string[]): Reply => {
  if (lastArgument(argv) === controllerBuildImage) {
    return { stdout: `${controllerImageId}\n` };
  }
  if (lastArgument(argv) === computeBuildImage) {
    return { stdout: `${computeImageId}\n` };
  }
  return { stdout: `${imageId}\n` };
};

// The push tool writes the pushed manifest digest to stdout.
const pushReply = (argv: string[]): Reply => {
  const destination = lastArgument(argv);
  if (destination.includes(computeImageRepository)) {
    return { stdout: `${computeDigest}\n` };
  }
  if (destination.includes(preparationBuilderRepository)) {
    return { stdout: `${builderDigest}\n` };
  }
  return { stdout: `${controllerDigest}\n` };
};

const kubectlReply = (argv: string[]): Reply => {
  // The registry PKI checks for the namespace before its apply; answer that
  // lookup honestly and keep the admin line for the exec step. No connection
  // keys Secret exists unless a test seeds one.
  if (argv.includes('get') && (argv.includes('namespace') || argv.includes('secret'))) {
    return { stdout: '' };
  }
  return { stdout: `${adminLine}\n` };
};

const defaultRules: Rule[] = [
  (argv) =>
    argv.join(' ') === 'docker info --format {{.MemTotal}}'
      ? { stdout: `${String(memory)}\n` }
      : undefined,
  (argv) =>
    argv[0] === 'bash' && argv[1]?.endsWith('/build-preparation-builder.sh')
      ? { stdout: `${builderContentImage}\n` }
      : undefined,
  (argv) =>
    dockerVerb(argv, 'network', 'inspect')
      ? { code: 1, stderr: `Error response from daemon: network ${lastArgument(argv)} not found` }
      : undefined,
  (argv) => (dockerVerb(argv, 'image', 'inspect') ? imageInspectReply(argv) : undefined),
  (argv, calls) =>
    dockerVerb(argv, 'inspect')
      ? argv[3] === registrySnapshotFormat
        ? registrySnapshot(registryId, registryCreateBinds(calls))
        : absentContainer(argv)
      : undefined,
  (argv) => {
    const listing = nodeImageListing(argv);
    return listing === undefined ? undefined : { stdout: listing };
  },
  (argv) =>
    argv.includes(k3dImage) && argv.includes('kubeconfig') ? { stdout: kubeconfig } : undefined,
  (argv) => (argv.includes(pushToolImage) ? pushReply(argv) : undefined),
  (argv) => (argv.includes(kubectlImage) ? kubectlReply(argv) : undefined),
];

export const defaultRespond = (argv: string[], calls: string[][] = []): Reply => {
  for (const rule of defaultRules) {
    const reply = rule(argv, calls);
    if (reply !== undefined) {
      return reply;
    }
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

const dockerInspectReply = (argv: string[]): Reply => {
  if (argv[3] === '{{.Id}}') {
    return { stdout: registryId };
  }
  return { stdout: argv[3]?.startsWith('{{.State.Status}}') ? 'running' : 'malm-cli' };
};

export const kubectlGets = (argv: string[], noun: string) =>
  argv.includes(kubectlImage) && argv.includes('get') && argv.includes(noun);

/** A started local server: both containers exist and the server carries our label. */
export const runningServer = (argv: string[]): Reply => {
  if (dockerVerb(argv, 'network', 'inspect')) {
    return { stdout: 'k3d|0' };
  }
  if (dockerVerb(argv, 'inspect')) {
    return dockerInspectReply(argv);
  }
  // A recorded cluster already has the namespace the PKI is applied into, and
  // the connection keys Secret a previous run created.
  if (kubectlGets(argv, 'namespace')) {
    return { stdout: 'namespace/malm\n' };
  }
  if (kubectlGets(argv, 'secret')) {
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

type SeedAdmin = { email: string; name: string; org: string; slug?: string };

export const seedState = async ({
  port = 3100,
  status = 'ready',
  admin = { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' },
  imageTag = contentTag,
}: {
  port?: number;
  status?: 'in_progress' | 'ready';
  admin?: SeedAdmin | null;
  imageTag?: string | null;
} = {}) => {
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
