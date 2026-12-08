import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { removeCredentialProfile } from '../credentials/credentials.ts';
import { serverKubeconfigPath, serverStatePath } from './state.ts';
import { controllerArtifactDir, serverRunner, type Reply } from './registry.fixture.ts';
import {
  catalog,
  contentTag,
  imageId,
  kubeconfig,
  registryId,
  runtimeSha256,
} from './model-gateway.constants.fixture.ts';

export * from './model-gateway.constants.fixture.ts';
export * from './model-gateway.values.fixture.ts';
export * from './model-gateway.respond.fixture.ts';
export { response } from './registry.fixture.ts';

const writeRuntimeBundle = async (argv: string[]) => {
  const bundle =
    argv[0] === 'bash' && argv[1]?.endsWith('/build-local-runtime.sh') ? argv[2] : undefined;
  if (bundle) {
    await mkdir(bundle, { recursive: true });
    await writeFile(join(bundle, 'runtime-images.json'), catalog);
    await writeFile(join(bundle, 'runtime-tool.iid'), imageId);
  }
};

const writeControllerArtifact = async (argv: string[]) => {
  const artifactDir = controllerArtifactDir(argv);
  if (artifactDir) {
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
};

/** Records argv and the stdin each call was given, so leaks can be checked. */
export const runner = (respond: (argv: string[], calls: string[][]) => Reply) => {
  const tools = serverRunner(respond);
  const run = async (argv: string[], options: { input?: string } = {}) => {
    const result = await tools.run(argv, options);
    if (result.code === 0) {
      await writeRuntimeBundle(argv);
      await writeControllerArtifact(argv);
    }
    return result;
  };
  return { calls: tools.calls, inputs: tools.inputs, run };
};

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
  await writeFile(join(dirname(nodeDockerfile), 'cri-containerd.apparmor.d'), 'profile x {}\n');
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

/** Collect what the command writes, so a leak test can inspect stdout and stderr. */
export const captureOutput =
  (sink: string[]) =>
  (chunk: string | Uint8Array): boolean => {
    sink.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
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
