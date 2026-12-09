import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { buildToolchains } from './build-source-image.ts';

// Docker Hub's anonymous limit is shared by every CRACI run, so gating builds pull
// these bases from the same mirror as the deployment images. The digests stay pinned.
const dockerfiles = [
  join(import.meta.dirname, 'runtime-base.Dockerfile'),
  join(import.meta.dirname, 'agents.Dockerfile'),
  join(import.meta.dirname, '../interfaces/mcp-readiness/Dockerfile'),
  join(import.meta.dirname, '../../execution/review/runtime/review.Dockerfile'),
];

test('every runtime recipe base image comes from the mirror', async () => {
  for (const path of dockerfiles) {
    const bases = (await readFile(path, 'utf8'))
      .split('\n')
      .filter((line) => line.startsWith('FROM '))
      .map((line) => line.slice('FROM '.length).split(' ')[0]);
    expect(bases.length).toBeGreaterThan(0);
    // `runtime-base` is the shared stage from runtime-base.Dockerfile.
    for (const base of bases.filter((name) => name !== 'runtime-base')) {
      expect(base).toMatch(/^mirror\.gcr\.io\/.+/u);
    }
  }
});

test('every source-build toolchain comes from the mirror', () => {
  for (const toolchain of Object.values(buildToolchains)) {
    expect(toolchain).toMatch(/^mirror\.gcr\.io\/.+/u);
  }
});
