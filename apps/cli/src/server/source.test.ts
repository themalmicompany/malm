import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { requireServerSource } from './source.ts';

const staleClone = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'malm-source-'));
  await mkdir(join(root, 'apps/cli/src'), { recursive: true });
  await writeFile(join(root, 'apps/cli/package.json'), '{}');
  return root;
};

describe('requireServerSource', () => {
  test('names the missing marker files and says to re-clone for a stale Malm repo', async () => {
    const root = await staleClone();
    const expected = {
      code: 'SOURCE_NOT_FOUND',
      message: `${root} looks like a Malm repository but is missing charts/malm/Chart.yaml and apps/api/Dockerfile.`,
      hint: 'Re-clone the repository (git clone https://github.com/themalmicompany/malm.git): its history was rewritten for 0.1.0, so git pull cannot update an older clone.',
    };

    await expect(requireServerSource(root)).rejects.toMatchObject(expected);
    await expect(requireServerSource(undefined, join(root, 'apps/cli/src'))).rejects.toMatchObject(
      expected,
    );
  });

  test('keeps the generic message when no Malm repo is involved', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'malm-source-'));

    await expect(requireServerSource(empty)).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
      message: `No Malm source checkout was found at ${empty}.`,
    });
  });
});
