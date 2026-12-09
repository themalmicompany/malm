import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { startRuntimeDownload } from './lifecycle/install/provision.ts';
import { ensureRuntimeImages, evalRuntimeImages } from './runtime-images.ts';
import type { ServerState } from './server.schema.ts';

const hex = (character: string) => character.repeat(64);
const image = (kind: 'agent' | 'reviewer', installations: string[], seed: string) => ({
  kind,
  reference: `ghcr.io/themalmicompany/malm-runtime@sha256:${hex(seed)}`,
  digest: `sha256:${hex(seed)}`,
  installations,
});
const claude = 'claude@2.1.308';
const codex = 'codex@0.164.0';
const opencode = 'opencode@1.19.4';
const images = [
  image('agent', [claude], '1'),
  image('agent', [codex], '2'),
  image('agent', [opencode], '3'),
  image('agent', [claude, codex, opencode], '4'),
  image('reviewer', [claude], '5'),
  image('reviewer', [codex], '6'),
  image('reviewer', [opencode], '7'),
];

describe('evalRuntimeImages', () => {
  test('a one-agent eval gets its agent image and only its own reviewer', () => {
    expect(evalRuntimeImages(images, ['claude'])).toStrictEqual([images[0], images[4]]);
  });

  test('a mixed-agent eval gets the smallest agent image with every CLI and each kind’s reviewer', () => {
    expect(evalRuntimeImages(images, ['claude', 'codex'])).toStrictEqual([
      images[3],
      images[4],
      images[5],
    ]);
  });
});

describe('ensureRuntimeImages', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'malm-runtime-images-'));
    vi.stubEnv('MALM_HOME', home);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  /** A registry that holds an image once a copy of it succeeded; copies can be slowed or failed. */
  const registry = (options: { copyMs?: number; failCopies?: number } = {}) => {
    const present = new Set<string>();
    const copied: string[] = [];
    let failures = options.failCopies ?? 0;
    const run = async (argv: string[]) => {
      const target = argv.at(-1) ?? '';
      if (argv.includes('inspect')) {
        const digest = target.slice(target.indexOf('@') + 1);
        return { code: present.has(digest) ? 0 : 1, stdout: '', stderr: 'manifest unknown' };
      }
      const source = argv.at(-2)?.replace('docker://', '') ?? '';
      const digest = source.slice(source.indexOf('@') + 1);
      copied.push(digest);
      await new Promise((resolve) => setTimeout(resolve, options.copyMs ?? 0));
      if (failures > 0) {
        failures -= 1;
        return { code: 1, stdout: '', stderr: 'connection reset' };
      }
      present.add(digest);
      return { code: 0, stdout: `${digest}\n`, stderr: '' };
    };
    return { run, copied, present };
  };

  test('copies only what the registry lacks, into the repository the catalog resolves', async () => {
    const fake = registry();
    fake.present.add(images[0]?.digest ?? '');
    const calls: string[][] = [];
    await ensureRuntimeImages(
      (argv) => {
        calls.push(argv);
        return fake.run(argv);
      },
      [images[0], images[4]].flatMap((entry) => (entry ? [entry] : [])),
      () => undefined,
    );
    expect(fake.copied).toStrictEqual([`sha256:${hex('5')}`]);
    expect(calls.find((argv) => argv.includes('copy'))?.slice(-2)).toStrictEqual([
      `docker://ghcr.io/themalmicompany/malm-runtime@sha256:${hex('5')}`,
      `docker://k3d-malm-registry:5000/malm/runtime/${hex('5')}:sha-${hex('5').slice(0, 12)}`,
    ]);
  });

  test('a failed copy reports SERVER_IMAGE_PULL_FAILED and the next call copies it again', async () => {
    const fake = registry({ failCopies: 1 });
    const claudeAgent = images.slice(0, 1);
    await expect(ensureRuntimeImages(fake.run, claudeAgent, () => undefined)).rejects.toMatchObject(
      {
        code: 'SERVER_IMAGE_PULL_FAILED',
        details: { image: 'claude agent runtime', stage: 'copy', stderr: 'connection reset' },
      },
    );
    expect(fake.present.size).toBe(0);
    await ensureRuntimeImages(fake.run, claudeAgent, () => undefined);
    expect(fake.copied).toStrictEqual([`sha256:${hex('1')}`, `sha256:${hex('1')}`]);
    expect(fake.present.has(`sha256:${hex('1')}`)).toBe(true);
  });

  test('a second caller waits for the running copy and then finds the image present', async () => {
    const fake = registry({ copyMs: 1500 });
    const claudeAgent = images.slice(0, 1);
    const messages: string[] = [];
    const first = ensureRuntimeImages(fake.run, claudeAgent, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await Promise.all([
      first,
      ensureRuntimeImages(fake.run, claudeAgent, (message) => messages.push(message)),
    ]);
    expect(fake.copied).toStrictEqual([`sha256:${hex('1')}`]);
    expect(messages).toStrictEqual(['Waiting for the claude agent runtime image download…']);
  });
});

describe('startRuntimeDownload', () => {
  const record = (runtime: boolean): ServerState => ({
    schema_version: 2,
    runtime: 'k3d',
    cluster: 'malm',
    registry: 'malm-registry',
    registry_created: true,
    status: 'ready',
    port: 3100,
    origin: 'http://127.0.0.1:3100',
    profile: 'local',
    controller_images: {
      controller: `k3d-malm-registry:5000/malm/controller@sha256:${hex('a')}`,
      compute: `k3d-malm-registry:5000/malm/eval/compute@sha256:${hex('b')}`,
      runtime_sha256: hex('c'),
      ...(runtime ? { runtime_images: images } : {}),
    },
  });

  test('starts the background download only when the record lists release runtime images', async () => {
    const start = vi.fn(() => Promise.resolve());
    await startRuntimeDownload({ startRuntimeDownload: start }, record(false));
    expect(start).not.toHaveBeenCalled();
    await startRuntimeDownload({ startRuntimeDownload: start }, record(true));
    expect(start).toHaveBeenCalledOnce();
  });
});
