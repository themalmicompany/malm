import { Readable } from 'node:stream';
import { beforeEach, expect, test, vi } from 'vitest';
import type { ObjectStore } from '@malm/object-storage';

/**
 * The controller's own uid 0 without `CAP_DAC_OVERRIDE` cannot enter a
 * `2000:2000 0700` directory. This fixture enforces that, so a misordered
 * hand-off fails here exactly as it does on the rehearsal host.
 */
vi.mock('node:fs/promises', async () => {
  const { runtimeHostFileSystem } = await import('../runtime-host.fixture.ts');
  return runtimeHostFileSystem();
});

import { stageCapturedFiles } from './transfers.ts';
import { assertRuntimeAccess, runtimeHost } from '../runtime-host.fixture.ts';

const host = runtimeHost();

const reset = () => {
  host.reset();
  host.seed('/rt', 'directory', { mode: 0o750 });
  host.seed('/rt/target', 'directory', { mode: 0o700 });
};

const store: ObjectStore = {
  readVerified: () => Promise.resolve(Readable.from([Buffer.from('hello')])),
  writeStaging: () => Promise.reject(new Error('unexpected staging write')),
  verify: () => Promise.reject(new Error('unexpected verify')),
  seal: () => Promise.reject(new Error('unexpected seal')),
  deleteStaging: () => Promise.resolve(),
  putJson: () => Promise.reject(new Error('unexpected put')),
  readJson: () => Promise.reject(new Error('unexpected read')),
  close: () => undefined,
};

const transfer = () => ({
  prefix: 'execution',
  staging: 'saved',
  grant: vi.fn(() => Promise.resolve()),
});
const files = (name: string) => [{ path: `files/${name}.txt`, bytes: 5, sha256: '0'.repeat(64) }];

beforeEach(reset);

test('a retry over a tree an earlier attempt handed over reclaims it before writing', async () => {
  await stageCapturedFiles(
    store,
    'bucket',
    transfer(),
    '/rt/target',
    files('first'),
    new AbortController().signal,
  );
  // An earlier attempt handed the tree to the runtime user.
  for (const path of ['/rt/target', '/rt/target/files', '/rt/target/files/first.txt']) {
    const entry = host.at(path);
    if (entry) {
      entry.uid = 2000;
      if (entry.kind === 'directory') {
        entry.mode = 0o700;
      }
    }
  }
  // The sealed tree is opaque to the controller. A staged retry must reclaim it
  // before touching a child path.
  expect(() =>
    assertRuntimeAccess((path) => host.at(path), '/rt/target/files', 0, { enter: true }),
  ).toThrow(/EACCES/u);

  await expect(
    stageCapturedFiles(
      store,
      'bucket',
      transfer(),
      '/rt/target',
      files('second'),
      new AbortController().signal,
    ),
  ).resolves.toBeUndefined();

  expect(host.at('/rt/target')?.uid).toBe(0);
  expect(host.at('/rt/target/files/second.txt')?.kind).toBe('file');
});
