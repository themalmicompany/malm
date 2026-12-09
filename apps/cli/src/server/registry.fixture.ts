import { createServer } from 'node:http';
import { onTestFinished } from 'vitest';
import { k3dImage } from './images.ts';

export const registryCreateBinds = (calls: string[][]): string[] => {
  const create = calls.findLast((argv) => {
    const subcommand = argv.indexOf(k3dImage) + 1;
    return subcommand > 0 && argv[subcommand] === 'registry' && argv[subcommand + 1] === 'create';
  });
  if (create === undefined) {
    return [];
  }
  const args = create.slice(create.indexOf(k3dImage) + 3);
  return args.filter((_, index) => args[index - 1] === '--volume');
};

let importedImage: string | undefined;

/** A node-side `ctr images tag` loads the image like an import does. */
const recordNodeTag = (argv: string[]) => {
  if (argv[0] === 'docker' && argv[1] === 'exec' && argv[3] === 'ctr' && argv[7] === 'tag') {
    importedImage = argv[10]?.replace(/^docker\.io\//u, '');
  }
};

/** Answers `crictl images` on every node with the image the last k3d import loaded. */
export const nodeImageListing = (argv: string[]): string | undefined => {
  const subcommand = argv.indexOf(k3dImage) + 1;
  if (subcommand > 0 && argv[subcommand] === 'image' && argv[subcommand + 1] === 'import') {
    importedImage = argv[subcommand + 2];
  }
  recordNodeTag(argv);
  if (argv[0] !== 'docker' || argv[1] !== 'exec' || argv[3] !== 'crictl') {
    return undefined;
  }
  return JSON.stringify({
    images: [{ repoTags: importedImage ? [`docker.io/${importedImage}`] : [] }],
  });
};

export type ProcessResult = { code: number; stdout: string; stderr: string };
export type Reply = Partial<ProcessResult>;
export type Responder = (argv: string[], calls: string[][]) => Reply | undefined;

const memory = 8 * 1024 ** 3;
const registryId = 'c'.repeat(64);
const imageId = `sha256:${'a'.repeat(64)}`;

const k3dKubeconfig = [
  'apiVersion: v1',
  'clusters:',
  '- cluster:',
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
  '  user: {}',
  '',
].join('\n');

/** The first responder with an answer wins. */
export const firstMatch =
  (responders: Responder[]): Responder =>
  (argv, calls) => {
    for (const responder of responders) {
      const reply = responder(argv, calls);
      if (reply !== undefined) {
        return reply;
      }
    }
    return undefined;
  };

/** No answer is a silent success. */
export const firstReply = (responders: Responder[]) => {
  const match = firstMatch(responders);
  return (argv: string[], calls: string[][]): Reply => match(argv, calls) ?? {};
};

export const response = (value: Reply): ProcessResult => ({
  code: value.code ?? 0,
  stdout: value.stdout ?? '',
  stderr: value.stderr ?? '',
});

/** Records argv, stdin and every result, so a leaked key can be found in all three. */
export const serverRunner = (respond: (argv: string[], calls: string[][]) => Reply) => {
  const calls: string[][] = [];
  const inputs: Array<string | undefined> = [];
  const results: ProcessResult[] = [];
  const run = (argv: string[], options: { input?: string } = {}) => {
    calls.push(argv);
    inputs.push(options.input);
    const result = response(respond(argv, calls));
    results.push(result);
    return Promise.resolve(result);
  };
  return { calls, inputs, results, run };
};

export const memoryReply: Responder = (argv) =>
  argv.join(' ') === 'docker info --format {{.MemTotal}}'
    ? { stdout: `${String(memory)}\n` }
    : undefined;

const imageInspectReply: Responder = (argv) =>
  argv[0] === 'docker' && argv[1] === 'image' && argv[2] === 'inspect'
    ? { stdout: `${imageId}\n` }
    : undefined;

const containerInspectReply: Responder = (argv, calls) => {
  if (argv[0] !== 'docker' || argv[1] !== 'inspect') {
    return undefined;
  }
  return argv[3] === '{"id":{{json .Id}},"binds":{{json .HostConfig.Binds}}}'
    ? { stdout: JSON.stringify({ id: registryId, binds: registryCreateBinds(calls) }) }
    : { code: 1, stderr: `Error response from daemon: No such container: ${argv.at(-1) ?? ''}` };
};

const nodeListingReply: Responder = (argv) => {
  const listing = nodeImageListing(argv);
  return listing === undefined ? undefined : { stdout: listing };
};

/** The organization API key the fixture's `create-admin` returns. */
export const fixtureAdminApiKey = 'malm_fixture-admin-key';

/** What the API pod's `create-admin` exec prints for a new admin with a password. */
export const createAdminReply: Responder = (argv) =>
  argv.includes('create-admin')
    ? {
        stdout: `${JSON.stringify({
          command: 'create-admin',
          organization: { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301' },
          passwordSet: true,
          apiKey: fixtureAdminApiKey,
        })}\n`,
      }
    : undefined;

const kubeconfigReply =
  (kubeconfig: string): Responder =>
  (argv) =>
    argv.includes(k3dImage) && argv.includes('kubeconfig') ? { stdout: kubeconfig } : undefined;

/** What the Docker engine and the k3d tool answer in every server suite. */
export const engineReply = (kubeconfig = k3dKubeconfig): Responder =>
  firstMatch([
    memoryReply,
    imageInspectReply,
    containerInspectReply,
    nodeListingReply,
    createAdminReply,
    kubeconfigReply(kubeconfig),
  ]);

/** Only the controller build writes the artifact; the builder build reads it. */
export const controllerArtifactDir = (argv: string[]): string | undefined => {
  const artifactIndex = argv.indexOf('--artifact-dir');
  const isControllerBuild =
    argv[0] === 'bash' && argv[1]?.endsWith('/build-controller-image.sh') === true;
  return isControllerBuild && artifactIndex !== -1 ? argv[artifactIndex + 1] : undefined;
};

const localIdentity = {
  actor: { kind: 'api-key', id: 'key_fixture' },
  organization: { id: '20000000-0000-4000-8000-000000000001', name: 'Malm', status: 'active' },
};

/** A loopback local API that answers /v1/me for `accepted` and `refusedStatus` (401 by default) for any other key. */
export const localApi = async (
  accepted: string,
  refusedStatus = 401,
  organizationStatus: 'active' | 'suspended' = 'active',
) => {
  const authorizations: Array<string | undefined> = [];
  const api = createServer((request, response) => {
    authorizations.push(request.headers.authorization);
    response.setHeader('content-type', 'application/json');
    if (request.headers.authorization === `Bearer ${accepted}`) {
      response.end(
        JSON.stringify({
          ...localIdentity,
          organization: { ...localIdentity.organization, status: organizationStatus },
        }),
      );
      return;
    }
    response.statusCode = refusedStatus;
    response.end(
      JSON.stringify({
        error: {
          code: 'ORG_API_KEY_INVALID',
          message: 'Invalid organization API key.',
          retryable: false,
          request_id: 'req_fixture',
          hint: 'Run malm login.',
        },
      }),
    );
  });
  await new Promise<void>((listening) => api.listen(0, '127.0.0.1', listening));
  onTestFinished(
    () =>
      new Promise<void>((closed) => {
        api.close(() => {
          closed();
        });
      }),
  );
  const address = api.address();
  if (!address || typeof address !== 'object') {
    throw new Error('The local API fixture has no port.');
  }
  return { port: address.port, authorizations };
};
