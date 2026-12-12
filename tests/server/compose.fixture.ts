import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, vi } from 'vitest';

export const hex = (digit: string): string => digit.repeat(64);

export const ghcr = (name: string, digit: string): string =>
  `ghcr.io/themalmicompany/malm-${name}@sha256:${hex(digit)}`;

export const releaseDigests = {
  api: ghcr('api', '1'),
  controller: ghcr('controller', '2'),
  compute: ghcr('compute', '3'),
  builder: ghcr('preparation-builder', '4'),
  runtime_sha256: hex('5'),
  runtime_catalog_sha256: hex('6'),
};

export const releaseManifest = () => ({
  schema_version: 1,
  version: '0.1.1',
  commit: 'a'.repeat(40),
  platforms: {
    'linux/amd64': {
      ...releaseDigests,
      runtime_images: [
        {
          kind: 'agent',
          reference: ghcr('runtime', '7'),
          digest: `sha256:${hex('7')}`,
          installations: ['claude@2.1.308'],
        },
      ],
    },
    'linux/arm64': {
      ...releaseDigests,
      runtime_images: [
        {
          kind: 'agent',
          reference: ghcr('runtime', '8'),
          digest: `sha256:${hex('8')}`,
          installations: ['claude@2.1.308'],
        },
      ],
    },
  },
});

export type Reply = { code?: number; stdout?: string; stderr?: string };

export const runner = (respond: (argv: string[], calls: string[][]) => Reply = () => ({})) => {
  const calls: string[][] = [];
  const inputs: Array<string | undefined> = [];
  const run = (argv: string[], options: { input?: string } = {}) => {
    calls.push(argv);
    inputs.push(options.input);
    const reply = respond(argv, calls);
    return Promise.resolve({
      code: reply.code ?? 0,
      stdout: reply.stdout ?? '',
      stderr: reply.stderr ?? '',
    });
  };
  return { calls, inputs, run };
};

export const adminLine = JSON.stringify({
  command: 'create-admin',
  user: { id: 'user_fixture', email: 'admin@malm.local' },
  organization: { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', name: 'Malm', slug: 'malm' },
  membership: { role: 'owner' },
  passwordSet: true,
  apiKey: 'malm_fixture-key',
});

/** A Docker that answers the two inspections `up` makes, and nothing else. */
export const dockerInfo = (argv: string[]): Reply | undefined => {
  const call = argv.join(' ');
  if (call === 'docker info --format {{.MemTotal}}') {
    return { stdout: `${String(8 * 1024 ** 3)}\n` };
  }
  if (call === 'docker info --format {{.OSType}}/{{.Architecture}}') {
    return { stdout: 'linux/x86_64\n' };
  }
  return undefined;
};

export const composeService = (options: {
  name: string;
  service: string;
  state: string;
  health?: string;
  exitCode?: number;
}): string =>
  JSON.stringify({
    Name: options.name,
    Service: options.service,
    State: options.state,
    ...(options.health === undefined ? {} : { Health: options.health }),
    ...(options.exitCode === undefined ? {} : { ExitCode: options.exitCode }),
  });

export let home: string;
export let packageRoot: string;

const composeTemplates = fileURLToPath(new URL('../../infra/compose/', import.meta.url));

/** A release-shaped CLI package: the image manifest and the compose project it ships. */
export const useComposeEnvironment = () => {
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'malm-compose-'));
    packageRoot = join(home, 'package');
    await mkdir(packageRoot, { recursive: true });
    await writeFile(
      join(packageRoot, 'server-images.json'),
      JSON.stringify(releaseManifest()),
      'utf8',
    );
    await cp(composeTemplates, join(packageRoot, 'infra/compose'), { recursive: true });
    vi.stubEnv('MALM_HOME', join(home, 'state'));
    vi.stubGlobal('MALM_CLI_VERSION', '0.1.1');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });
};

export const readEnvFile = async (path: string): Promise<Record<string, string>> => {
  const contents = await readFile(path, 'utf8');
  return Object.fromEntries(
    contents
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const separator = line.indexOf('=');
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
};
