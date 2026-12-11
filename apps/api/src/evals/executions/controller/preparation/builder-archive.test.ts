import { beforeEach, expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorCode } from '@malm/os-compat';
import { portablePreparationResultSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { archiveReceiptSchema } from './preparation.schema.ts';
import { preparationBuilderSchema } from '../runtime/child.schema.ts';

vi.mock('node:child_process', async (importOriginal) =>
  (await import('./builder-host.fixture.ts')).childProcessDouble(await importOriginal()),
);
vi.mock('../control.ts', async () => (await import('./builder-host.fixture.ts')).controlDouble());
vi.mock('../runtime/child.ts', async () =>
  (await import('./builder-host.fixture.ts')).childDouble(),
);
vi.mock('../runtime/child-pod.ts', async () =>
  (await import('./builder-host.fixture.ts')).childPodDouble(),
);
vi.mock('node:fs/promises', async (importOriginal) =>
  (await import('./builder-host.fixture.ts')).filesDouble(await importOriginal()),
);

import { validateBuilderArchive } from './builder-archive.ts';
import { config } from './builder.fixture.ts';
import { host } from './builder-host.fixture.ts';
import { runControllerRegistry } from '../runtime/child.ts';
import { preparationBuilderJournal } from '../runtime/child-pod.ts';

const builderUnit = 'malm-preparation-' + 'a'.repeat(32);
const coordinatorUid = '10000000-0000-4000-8000-000000000001';
const builderUid = '10000000-0000-4000-8000-000000000002';
const sha256Hex = (content: string) => createHash('sha256').update(content).digest('hex');
type Preparation = z.infer<typeof portablePreparationResultSchema>;

const preparationFixture = (directory: string): Preparation =>
  portablePreparationResultSchema.parse({
    candidate: {
      kind: 'mcp-http',
      name: 'inventory',
      url: 'https://example.invalid/mcp',
      identity: { name: 'inventory' },
      inspection: { kind: 'mcp', tools: [] },
      runtime: {
        kind: 'docker',
        image: 'saved-image',
        image_id: `sha256:${'a'.repeat(64)}`,
        platform: 'linux/arm64',
        agent_installations: ['codex', 'claude'],
        working_directory: '/workspace',
      },
    },
    image_export: {
      protocol: 'preparation_image_export_v1',
      owner: {
        org_id: '20000000-0000-4000-8000-000000000001',
        evaluation_id: '20000000-0000-4000-8000-000000000002',
        execution_id: '20000000-0000-4000-8000-000000000003',
        request_id: '20000000-0000-4000-8000-000000000004',
        owner_epoch: 1,
        config_sha256: 'c'.repeat(64),
        input_sha256: 'd'.repeat(64),
      },
      candidate_sha256: 'e'.repeat(64),
      archive: join(directory, 'exports', 'image.tar'),
      archive_sha256: 'f'.repeat(64),
      archive_bytes: 1024,
      digest: `sha256:${'a'.repeat(64)}`,
      image_id: `sha256:${'b'.repeat(64)}`,
      platform: 'linux/arm64',
    },
    stopped: {
      kind: 'pod',
      schema_version: 1,
      preparation_sha256: 'a'.repeat(64),
      exit_code: 0,
    },
  });

const builderFixture = (uid = builderUid) =>
  preparationBuilderSchema.parse({
    protocol: 'controller_preparation_builder_v1',
    unit: builderUnit,
    preparation_id: 'a'.repeat(32),
    namespace: 'malm-preparation',
    name: 'builder-' + 'a'.repeat(32),
    uid,
    pod_ip: '10.0.0.1',
    observed_at: new Date().toISOString(),
  });

const receiptFixture = (
  preparation: Preparation,
  evidence: { sha256: string; bytes: number },
  coordinator = coordinatorUid,
) =>
  archiveReceiptSchema.parse({
    coordinator_uid: coordinator,
    builder_uid: builderUid,
    preparation,
    inventory: {
      archive: { sha256: 'f'.repeat(64), bytes: 1024, path: 'candidate-build-a1/candidate.tar' },
      evidence: [
        {
          sha256: evidence.sha256,
          bytes: evidence.bytes,
          path: 'candidate-build-a1/probes/verified',
        },
      ],
    },
  });

const probePath = (directory: string) => join(directory, 'exports', 'probes', 'verified');
const registryReply = (configDigest: string) => ({
  code: 0,
  stdout: JSON.stringify({ config_digest: configDigest }),
  stderr: '',
});

/** Write the export fact and builder journal so the real controller readers load them. */
const sealFacts = async (
  directory: string,
  receipt: ReturnType<typeof receiptFixture>,
  builder: ReturnType<typeof builderFixture>,
) => {
  const journal = join(directory, 'builder-journal');
  await mkdir(journal, { recursive: true });
  await writeFile(join(directory, 'builder-export.json'), JSON.stringify(receipt) + '\n', {
    mode: 0o600,
  });
  await writeFile(join(journal, 'builder.json'), JSON.stringify(builder) + '\n', { mode: 0o600 });
  vi.mocked(preparationBuilderJournal).mockReturnValue(journal);
};

const validate = (directory: string, preparation: Preparation, coordinator = coordinatorUid) =>
  validateBuilderArchive(
    config,
    { unit: builderUnit, directory, coordinatorUid: coordinator, preparation },
    new AbortController().signal,
  );

beforeEach(() => {
  host.probeOwnership.uid = 0;
  vi.mocked(runControllerRegistry).mockReset();
  vi.mocked(preparationBuilderJournal).mockReset();
});

test('validateBuilderArchive refuses a receipt from a different coordinator UID', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(
        preparation,
        { sha256: sha256Hex('ok'), bytes: 2 },
        '10000000-0000-4000-8000-000000000009',
      ),
      builderFixture(),
    );
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation archive receipt differs from the controller-captured builder output.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses a missing builder journal or a differing builder UID', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    const evidence = { sha256: sha256Hex('ok'), bytes: 2 };

    // No builder.json: the export has no owning builder to verify against.
    const journal = join(directory, 'builder-journal');
    await mkdir(journal, { recursive: true });
    await writeFile(
      join(directory, 'builder-export.json'),
      JSON.stringify(receiptFixture(preparation, evidence)) + '\n',
      { mode: 0o600 },
    );
    vi.mocked(preparationBuilderJournal).mockReturnValue(journal);
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation archive receipt differs from the controller-captured builder output.',
    );

    // A builder exists but is not the one the receipt names.
    await sealFacts(
      directory,
      receiptFixture(preparation, evidence),
      builderFixture('10000000-0000-4000-8000-000000000010'),
    );
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation archive receipt differs from the controller-captured builder output.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses a receipt whose preparation differs from the captured result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    const tampered = portablePreparationResultSchema.parse({
      ...preparation,
      image_export: { ...preparation.image_export, image_id: `sha256:${'c'.repeat(64)}` },
    });
    await expect(validate(directory, tampered)).rejects.toThrow(
      'Preparation archive receipt differs from the controller-captured builder output.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses a registry config digest that differs from the owned image', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(registryReply(`sha256:${'c'.repeat(64)}`));
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation image config differs from the owned builder output.',
    );
    expect(vi.mocked(runControllerRegistry).mock.calls[0]?.[1]).toMatchObject({
      operation: 'validate_candidate',
      image_export: preparation.image_export,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Probe evidence must be root-owned, single-link, 0400 and carry the recorded
// sha256, so each refusal below runs the real loop. A symlink (ELOOP) and a
// non-root-owned file need no stub; hard-link, content and size mismatches stub
// the reported uid to 0 so the ownership gate does not mask them. A fully
// sealed probe cannot be produced as non-root, so no green path is asserted.

test('validateBuilderArchive refuses a probe evidence file that is a symlink', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(
      registryReply(preparation.image_export.image_id),
    );
    await mkdir(join(directory, 'exports', 'probes'), { recursive: true });
    await writeFile(join(directory, 'exports', 'verified-target'), 'ok');
    await symlink(join(directory, 'exports', 'verified-target'), probePath(directory));
    const error = await validate(directory, preparation).catch((reason: unknown) => reason);
    expect(errorCode(error)).toBe('ELOOP');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses probe evidence that is not root-owned', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    host.probeOwnership.uid = 1000;
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(
      registryReply(preparation.image_export.image_id),
    );
    await mkdir(join(directory, 'exports', 'probes'), { recursive: true });
    await writeFile(probePath(directory), 'ok', { mode: 0o400 });
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation probe evidence no longer matches its sealed receipt.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses probe evidence that is hard-linked', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(
      registryReply(preparation.image_export.image_id),
    );
    await mkdir(join(directory, 'exports', 'probes'), { recursive: true });
    await writeFile(probePath(directory), 'ok', { mode: 0o400 });
    await link(probePath(directory), join(directory, 'exports', 'verified-hardlink'));
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation probe evidence no longer matches its sealed receipt.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses probe evidence whose content differs from its receipt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(
      registryReply(preparation.image_export.image_id),
    );
    await mkdir(join(directory, 'exports', 'probes'), { recursive: true });
    await writeFile(probePath(directory), 'no', { mode: 0o400 });
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation probe evidence differs from its sealed receipt.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('validateBuilderArchive refuses probe evidence whose size differs from its receipt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-validate-'));
  try {
    const preparation = preparationFixture(directory);
    await sealFacts(
      directory,
      receiptFixture(preparation, { sha256: sha256Hex('ok'), bytes: 2 }),
      builderFixture(),
    );
    vi.mocked(runControllerRegistry).mockResolvedValue(
      registryReply(preparation.image_export.image_id),
    );
    await mkdir(join(directory, 'exports', 'probes'), { recursive: true });
    await writeFile(probePath(directory), 'okok', { mode: 0o400 });
    await expect(validate(directory, preparation)).rejects.toThrow(
      'Preparation probe evidence no longer matches its sealed receipt.',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
