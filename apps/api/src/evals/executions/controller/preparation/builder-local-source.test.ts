import { expect, test, vi } from 'vitest';
import { parseJson } from '@malm/contracts';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inputManifestSchema, preparationLocalSourceBytesLimit } from '@malm/eval-contracts';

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

import {
  bindSealedInputManifest,
  readStagedLocalSource,
  readStagedPluginFolder,
} from './builder-local-source.ts';

const sha256Hex = (content: string) => createHash('sha256').update(content).digest('hex');

const localSourceBytes = Buffer.from('the built linux executable');
const localSourceSha = createHash('sha256').update(localSourceBytes).digest('hex');

const stagedLocalInputs = async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-local-source-'));
  const inputs = join(root, 'inputs');
  await mkdir(inputs);
  return { root, inputs };
};

const localManifest = (path: string, overrides: { bytes?: number; sha256?: string } = {}) => ({
  files: [
    {
      path,
      bytes: overrides.bytes ?? localSourceBytes.length,
      sha256: overrides.sha256 ?? localSourceSha,
    },
  ],
});

test('a staged local source is read once and bound to the input manifest', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), localSourceBytes, { mode: 0o400 });
    const source = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool'),
    });
    expect(source).toStrictEqual({
      sha256: localSourceSha,
      bytes: localSourceBytes.length,
      body: localSourceBytes,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source that is a symlink is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(root, 'real'), localSourceBytes);
    await symlink(join(root, 'real'), join(inputs, 'tool'));
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool'),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source that resolves outside the inputs directory is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'tool'), localSourceBytes);
    await symlink(outside, join(inputs, 'link'));
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'link/tool',
      manifest: localManifest('link/tool'),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source whose bytes differ from its manifest checksum is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), localSourceBytes, { mode: 0o400 });
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool', { sha256: '0'.repeat(64) }),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source above the cap is refused as too large', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), localSourceBytes, { mode: 0o400 });
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool', { bytes: preparationLocalSourceBytesLimit + 1 }),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_TOO_LARGE',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source path missing from the manifest is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), localSourceBytes, { mode: 0o400 });
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('other'),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an empty staged local source is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), Buffer.alloc(0), { mode: 0o400 });
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool', { bytes: 0 }),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged local source whose size differs from the manifest is refused', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await writeFile(join(inputs, 'tool'), localSourceBytes, { mode: 0o400 });
    const error = await readStagedLocalSource({
      inputsDirectory: inputs,
      path: 'tool',
      manifest: localManifest('tool', { bytes: localSourceBytes.length + 1 }),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'ChildPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const manifestFixture = () =>
  inputManifestSchema.parse({
    schema_version: 1,
    org_id: '20000000-0000-4000-8000-000000000001',
    evaluation_id: '20000000-0000-4000-8000-000000000002',
    revision: 1,
    upload_id: '20000000-0000-4000-8000-000000000005',
    files: [
      {
        path: 'tool',
        bytes: localSourceBytes.length,
        sha256: localSourceSha,
        key: 'orgs/example/inputs/files/0-tool',
      },
    ],
  });

test('the sealed local manifest is bound to the reference, its bytes and the scope', () => {
  const manifest = manifestFixture();
  const json = JSON.stringify(manifest);
  const reference = {
    key: 'orgs/example/inputs/manifest.json',
    sha256: sha256Hex(json),
    bytes: Buffer.byteLength(json),
    revision: 1,
  };
  const scope = { org_id: manifest.org_id, evaluation_id: manifest.evaluation_id };
  const bind = (
    overrides: Partial<{
      manifest: typeof manifest;
      manifestSource: Record<string, unknown> | null;
      reference: typeof reference;
      scope: typeof scope;
    }> = {},
  ) => {
    bindSealedInputManifest({
      manifest,
      manifestSource: { reference, json },
      reference,
      path: 'tool',
      scope,
      ...overrides,
    });
  };

  expect(() => {
    bind();
  }).not.toThrow();

  const refused = (overrides: Parameters<typeof bind>[0]) => {
    try {
      bind(overrides);
      return undefined;
    } catch (error) {
      return error;
    }
  };
  expect(refused({ manifest: { ...manifest, revision: 2 } })).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
  expect(refused({ reference: { ...reference, sha256: '0'.repeat(64) } })).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
  expect(refused({ manifestSource: { reference, json: json + ' ' } })).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
  expect(
    refused({ scope: { ...scope, org_id: '20000000-0000-4000-8000-000000000009' } }),
  ).toMatchObject({
    name: 'ChildPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
});

test('a staged plugin folder bundles only the sealed files under its path', async () => {
  const { root, inputs } = await stagedLocalInputs();
  try {
    await mkdir(join(inputs, 'plugin/.claude-plugin'), { recursive: true });
    await writeFile(join(inputs, 'plugin/.claude-plugin/plugin.json'), localSourceBytes);
    await writeFile(join(inputs, 'plugin/empty.md'), '');
    await writeFile(join(inputs, 'other'), localSourceBytes);
    const empty = createHash('sha256').update('').digest('hex');
    const manifest = {
      files: [
        { path: 'other', bytes: localSourceBytes.length, sha256: localSourceSha },
        {
          path: 'plugin/.claude-plugin/plugin.json',
          bytes: localSourceBytes.length,
          sha256: localSourceSha,
        },
        { path: 'plugin/empty.md', bytes: 0, sha256: empty, executable: true as const },
      ],
    };
    const folder = await readStagedPluginFolder({
      inputsDirectory: inputs,
      path: 'plugin',
      manifest,
    });
    expect(parseJson(folder.body.toString('utf8'))).toStrictEqual({
      files: [
        { path: '.claude-plugin/plugin.json', content: localSourceBytes.toString('base64') },
        { path: 'empty.md', content: '', executable: true },
      ],
    });
    expect(folder.sha256).toBe(createHash('sha256').update(folder.body).digest('hex'));
    await expect(
      readStagedPluginFolder({ inputsDirectory: inputs, path: 'missing', manifest }),
    ).rejects.toThrow('has no uploaded files');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
