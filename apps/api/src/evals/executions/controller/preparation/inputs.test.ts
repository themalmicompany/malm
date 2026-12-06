import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { beforeEach, expect, test, vi } from 'vitest';
import type { ObjectStore } from '@malm/object-storage';
import { inputManifestSchema } from '@malm/eval-contracts';

/**
 * The controller runs as uid 0 with gid 2000 and no `CAP_DAC_OVERRIDE`, so a
 * directory it handed to uid 2000 is opaque to it. This fixture enforces that,
 * so a directory sealed before its files are written fails here exactly as it
 * does in pod mode.
 */
vi.mock('node:fs/promises', async () => {
  const { runtimeHostFileSystem } = await import('../runtime-host.fixture.ts');
  return runtimeHostFileSystem();
});

const facts = vi.hoisted(() => ({ optionalControllerFact: vi.fn() }));

vi.mock('../state.ts', () => ({
  optionalControllerFact: facts.optionalControllerFact,
  saveControllerFact: vi.fn(),
}));

import { copyControllerInputs } from './inputs.ts';
import { runtimeHost } from '../runtime-host.fixture.ts';

const host = runtimeHost();

const org_id = '10000000-0000-4000-8000-000000000001';
const evaluation_id = '10000000-0000-4000-8000-000000000002';
const execution_id = '10000000-0000-4000-8000-000000000003';
const upload_id = '10000000-0000-4000-8000-000000000006';
const scope = { org_id, evaluation_id, execution_id };
const prefix = `orgs/${org_id}/evaluations/${evaluation_id}/inputs/${upload_id}`;

const sha256 = (body: string) => createHash('sha256').update(body).digest('hex');

beforeEach(() => {
  host.reset();
  host.seed('/runtime', 'directory', { mode: 0o700 });
  facts.optionalControllerFact.mockReset();
  facts.optionalControllerFact.mockResolvedValue(undefined);
});

test('copies nested and top-level inputs, then seals every directory to 0550', async () => {
  const bodies = [
    { path: 'fixture/bin/hook', body: 'fixture-bin' },
    { path: 'notes.txt', body: 'notes' },
  ];
  const objects = new Map<string, Buffer>();
  const files = bodies.map(({ path, body }, index) => {
    const digest = sha256(body);
    const key = `${prefix}/files/${String(index)}-${digest}`;
    objects.set(key, Buffer.from(body));
    return { path, bytes: Buffer.byteLength(body), sha256: digest, key };
  });
  const manifest = inputManifestSchema.parse({
    schema_version: 1,
    org_id,
    evaluation_id,
    revision: 4,
    upload_id,
    files,
  });
  const manifestJson = JSON.stringify(manifest);
  const ref = {
    key: `${prefix}/manifest.json`,
    bytes: Buffer.byteLength(manifestJson),
    sha256: sha256(manifestJson),
    revision: 4,
  };
  objects.set(ref.key, Buffer.from(manifestJson));
  const read = (key: string) => {
    const body = objects.get(key);
    if (!body) {
      throw new Error(`missing object ${key}`);
    }
    return body;
  };
  const store: ObjectStore = {
    readVerified: (input) => Promise.resolve(Readable.from([read(input.key)])),
    writeStaging: () => Promise.reject(new Error('unexpected staging write')),
    verify: () => Promise.reject(new Error('unexpected verify')),
    seal: () => Promise.reject(new Error('unexpected seal')),
    deleteStaging: () => Promise.reject(new Error('unexpected delete')),
    putJson: () => Promise.reject(new Error('unexpected put')),
    readJson: () => Promise.reject(new Error('unexpected read')),
    close: () => undefined,
  };

  const directory = await copyControllerInputs(
    store,
    'bucket',
    scope,
    ref,
    '/runtime',
    new AbortController().signal,
  );

  expect(directory).toBe('/runtime/inputs');
  expect(host.at('/runtime/inputs/fixture/bin/hook')?.body.toString()).toBe('fixture-bin');
  expect(host.at('/runtime/inputs/notes.txt')?.body.toString()).toBe('notes');
  for (const path of [
    '/runtime/inputs',
    '/runtime/inputs/fixture',
    '/runtime/inputs/fixture/bin',
  ]) {
    expect(host.at(path), path).toMatchObject({
      kind: 'directory',
      uid: 0,
      gid: 2000,
      mode: 0o550,
    });
  }
  for (const path of ['/runtime/inputs/fixture/bin/hook', '/runtime/inputs/notes.txt']) {
    expect(host.at(path), path).toMatchObject({ kind: 'file', uid: 0, gid: 2000, mode: 0o440 });
  }
});
