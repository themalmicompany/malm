import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathExists } from '../files.ts';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { serverDown, serverUp } from './lifecycle.ts';
import { serverReset } from './operations.ts';
import { ensureServerPki, serverPkiDirectory } from './pki.ts';
import { helmImage, k3dImage, kubectlImage } from './images.ts';
import { serverKubeconfigPath, serverStatePath, writeServerState } from './state.ts';
import type { ServerState } from './server.schema.ts';
import { nodeImageListing, registryCreateBinds } from './registry.fixture.ts';

const boundary = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: () => Promise.resolve([]),
}));

const memory = 8 * 1024 ** 3;
const registryId = 'c'.repeat(64);
const imageId = `sha256:${'a'.repeat(64)}`;
const contentTag = `sha-${'a'.repeat(12)}`;
const kubeconfig = [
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
  '  user:',
  '    client-certificate-data: ZmFrZQ==',
  '',
].join('\n');

type ProcessResult = { code: number; stdout: string; stderr: string };

const response = (value: { code?: number; stdout?: string; stderr?: string }): ProcessResult => ({
  code: value.code ?? 0,
  stdout: value.stdout ?? '',
  stderr: value.stderr ?? '',
});

/** Records argv, stdin and every result, so a leaked key can be found in all three. */
const runner = (
  respond: (argv: string[], calls: string[][]) => Partial<ProcessResult> = () => ({}),
) => {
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

/** A cluster and registry this CLI owns, unless a test says otherwise. */
const runningServer = (argv: string[], calls: string[][]) => {
  if (argv[0] === 'docker' && argv[1] === 'inspect') {
    if (argv[3] === '{{.Id}}') {
      return { stdout: registryId };
    }
    return argv[3]?.startsWith('{{.State.Status}}')
      ? { stdout: 'running' }
      : { stdout: 'malm-cli' };
  }
  return defaultRespond(argv, calls);
};

/** Only the registry container exists: an `up` stopped before the cluster was created. */
const registryOnly = (argv: string[], calls: string[][]) => {
  if (argv[0] === 'docker' && argv[1] === 'inspect' && argv.includes('k3d-malm-registry')) {
    if (argv[3] === '{{.Id}}') {
      return { stdout: registryId };
    }
    return argv[3]?.startsWith('{{.State.Status}}')
      ? { stdout: 'running' }
      : { stdout: 'malm-cli' };
  }
  return defaultRespond(argv, calls);
};

const defaultRespond = (argv: string[], calls: string[][]) => {
  const command = argv.join(' ');
  if (command === 'docker info --format {{.MemTotal}}') {
    return { stdout: `${String(memory)}\n` };
  }
  if (argv[0] === 'docker' && argv[1] === 'image' && argv[2] === 'inspect') {
    return { stdout: `${imageId}\n` };
  }
  if (argv[0] === 'docker' && argv[1] === 'network' && argv[2] === 'inspect') {
    return { stdout: 'k3d|0' };
  }
  if (argv[0] === 'docker' && argv[1] === 'inspect') {
    return argv[3] === '{"id":{{json .Id}},"binds":{{json .HostConfig.Binds}}}'
      ? { stdout: JSON.stringify({ id: registryId, binds: registryCreateBinds(calls) }) }
      : { code: 1, stderr: `Error response from daemon: No such container: ${argv.at(-1) ?? ''}` };
  }
  const listing = nodeImageListing(argv);
  if (listing !== undefined) {
    return { stdout: listing };
  }
  if (argv.includes(k3dImage) && argv.includes('kubeconfig')) {
    return { stdout: kubeconfig };
  }
  return {};
};

const kubectlBase = (stdin = false, namespace = 'malm') => [
  'docker',
  'run',
  '--rm',
  ...(stdin ? ['-i'] : []),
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

let home: string;
let source: string;

const createSource = async (root: string): Promise<string> => {
  const directory = join(root, 'checkout');
  await mkdir(join(directory, 'charts/malm'), { recursive: true });
  await mkdir(join(directory, 'apps/api'), { recursive: true });
  await writeFile(join(directory, 'charts/malm/Chart.yaml'), 'apiVersion: v2\nname: malm\n');
  await writeFile(join(directory, 'apps/api/Dockerfile'), 'FROM scratch\n');
  return directory;
};

const record = (extra: Partial<ServerState> = {}): ServerState => ({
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
  ...extra,
});

const seed = async (extra: Partial<ServerState> = {}): Promise<void> => {
  await mkdir(dirname(serverStatePath()), { recursive: true, mode: 0o700 });
  await writeServerState(record(extra));
  await writeFile(serverKubeconfigPath(), kubeconfig, { mode: 0o600 });
};

beforeEach(async () => {
  boundary.remove.mockReset();
  boundary.remove.mockResolvedValue(false);
  home = await mkdtemp(join(tmpdir(), 'malm-registry-pki-home-'));
  source = await createSource(home);
  vi.stubEnv('MALM_HOME', join(home, 'state'));
  vi.stubEnv('DOCKER_HOST', undefined);
  vi.stubEnv('ANTHROPIC_API_KEY', undefined);
  vi.stubEnv('OPENAI_API_KEY', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('registry PKI on k3d', () => {
  test('up applies both Secrets once, through stdin, and records them', async () => {
    const { calls, inputs, results, run } = runner(defaultRespond);

    await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), imageTag: contentTag },
    );

    const applies = calls.filter((argv) => argv.includes(kubectlImage) && argv.includes('apply'));
    expect(applies).toStrictEqual([[...kubectlBase(true), 'apply', '-f', '-']]);

    const manifest = inputs[calls.indexOf(applies[0] ?? [])];
    expect(manifest).toContain('name: malm-registry-ca');
    expect(manifest).toContain('name: malm-registry-push');
    expect(manifest).toContain('BEGIN CERTIFICATE');
    expect(manifest).toContain('BEGIN PRIVATE KEY');

    // Key material stays on stdin: never an argument, never captured output.
    expect(calls.map((argv) => argv.join(' ')).join('\n')).not.toContain('BEGIN');
    expect(results.map((result) => `${result.stdout}${result.stderr}`).join('\n')).not.toContain(
      'BEGIN',
    );

    const written: unknown = JSON.parse(await readFile(serverStatePath(), 'utf8'));
    expect(written).toMatchObject({ pki_created: true, registry_secrets_created: true });
    expect(await pathExists(serverPkiDirectory())).toBe(true);
  });

  test('a failing apply keeps the claim but never echoes certificate material', async () => {
    const { run } = runner((argv, calls) => {
      if (argv.includes(kubectlImage) && argv.includes('apply')) {
        return {
          code: 1,
          stderr:
            'error: invalid object\n-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
        };
      }
      return defaultRespond(argv, calls);
    });

    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), imageTag: contentTag },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'REGISTRY_PKI_FAILED' });
    expect(JSON.stringify(failure)).not.toContain('BEGIN');
    expect(JSON.stringify(failure)).toContain('[redacted]');
    // A failed apply may have created one Secret, so the claim stays and the
    // next `up` reuses the same CA instead of rebuilding a trusted one.
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      pki_created: true,
      registry_secrets_created: true,
    });
    expect(await pathExists(serverPkiDirectory())).toBe(true);
  });

  test('redacts a PEM block before the stderr tail can cut it into base64 lines', async () => {
    const body = Array.from({ length: 60 }, () => 'QUJD'.repeat(16)).join('\n');
    const { run } = runner((argv, calls) => {
      if (argv.includes(kubectlImage) && argv.includes('apply')) {
        return {
          code: 1,
          stderr: `error: invalid object\n-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`,
        };
      }
      return defaultRespond(argv, calls);
    });

    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), imageTag: contentTag },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'REGISTRY_PKI_FAILED' });
    // The tail keeps the last 40 lines, which is only part of this block, so
    // the block must be stripped before the tail is taken.
    expect(JSON.stringify(failure)).not.toContain('QUJD');
    expect(JSON.stringify(failure)).toContain('[redacted]');
  });

  test('a rerun reuses the CA and applies the same certificates again', async () => {
    await seed({ pki_created: true, registry_secrets_created: true });
    const { pki } = await ensureServerPki();
    const { calls, run } = runner(runningServer);

    await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(true), imageTag: contentTag },
    );

    expect(calls.filter((argv) => argv.includes('apply'))).toHaveLength(1);
    expect(await readFile(join(serverPkiDirectory(), 'ca.crt'), 'utf8')).toBe(pki.caCertificate);
  });

  test('down deletes both Secrets by name and removes the PKI directory', async () => {
    await seed({ pki_created: true, registry_secrets_created: true });
    await ensureServerPki();
    const { calls, run } = runner(runningServer);

    await serverDown({ run });

    const deleted = calls.filter((argv) => argv.includes(kubectlImage) && argv.includes('delete'));
    expect(deleted).toStrictEqual([
      [
        ...kubectlBase(),
        'delete',
        'secret',
        '--ignore-not-found',
        'malm-registry-ca',
        'malm-registry-push',
      ],
    ]);
    expect(await pathExists(serverPkiDirectory())).toBe(false);
  });

  test('refuses when only the registry survives an interrupted up and the PKI is gone', async () => {
    // The registry reads its mounted certificates only at start, so a new CA would never reach it.
    await seed({ pki_created: true });
    const { calls, run } = runner(registryOnly);

    await expect(
      serverUp({ source }, { run, portInUse: () => Promise.resolve(true) }),
    ).rejects.toMatchObject({ code: 'REGISTRY_PKI_MISSING' });
    expect(calls.some((argv) => argv.includes('create'))).toBe(false);
  });

  test('refuses to start when the record owns a PKI the disk no longer has', async () => {
    await seed({ pki_created: true, registry_secrets_created: true });
    const { calls, run } = runner(runningServer);

    await expect(
      serverUp({ source }, { run, portInUse: () => Promise.resolve(true) }),
    ).rejects.toMatchObject({ code: 'REGISTRY_PKI_MISSING' });
    expect(calls.some((argv) => argv[0] === 'pnpm')).toBe(false);
  });

  test('reset keeps the CA and reapplies the Secrets after deleting them', async () => {
    await seed({
      pki_created: true,
      registry_secrets_created: true,
      admin: { email: 'admin@example.com', name: 'Ada Admin', org: 'Acme' },
    });
    await ensureServerPki();
    const before = await readFile(join(serverPkiDirectory(), 'ca.crt'), 'utf8');
    const { calls, run } = runner((argv, calls) => {
      if (argv.includes(helmImage) && argv.includes('list')) {
        return {
          stdout: JSON.stringify([{ name: 'malm', revision: '1', status: 'deployed' }]),
        };
      }
      if (argv.includes(kubectlImage) && argv.includes('exec')) {
        return {
          stdout: `${JSON.stringify({
            command: 'create-admin',
            setPasswordUrl: 'http://127.0.0.1:3100/set-password?token=fixture',
          })}\n`,
        };
      }
      return runningServer(argv, calls);
    });

    await serverReset({ yes: true, source }, { run, stdinIsTty: false });

    const deleted = calls.find(
      (argv) =>
        argv.includes(kubectlImage) && argv.includes('delete') && argv.includes('malm-registry-ca'),
    );
    expect(deleted).toContain('malm-registry-push');
    expect(calls.filter((argv) => argv.includes('apply'))).toHaveLength(1);
    expect(await readFile(join(serverPkiDirectory(), 'ca.crt'), 'utf8')).toBe(before);
  });
});
