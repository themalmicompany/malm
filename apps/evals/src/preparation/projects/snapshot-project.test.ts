import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

import { snapshotProject } from './snapshot-project.ts';

test('project snapshots exclude private storage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-private-snapshot-'));
  try {
    const project = join(root, 'project');
    const output = join(root, 'snapshot');
    for (const name of ['.malm']) {
      await mkdir(join(project, 'src', name), { recursive: true });
      await writeFile(join(project, 'src', name, 'private.json'), 'private fixture');
    }
    const source = 'export const value = 1;\n';
    await writeFile(join(project, 'src/index.ts'), source, { mode: 0o644 });
    const files = [
      {
        path: 'src/index.ts',
        sha256: createHash('sha256').update(source).digest('hex'),
        executable: false,
      },
    ];
    expect(await snapshotProject(project, ['src'], output)).toStrictEqual({
      sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
      files,
      excluded: ['src/.malm'],
    });
    expect(await readdir(join(output, 'src'))).toStrictEqual(['index.ts']);
    expect(await readFile(join(output, 'src/index.ts'), 'utf8')).toStrictEqual(source);
    await expect(snapshotProject(project, ['src/.malm/private.json'])).rejects.toThrow(
      /selects excluded path/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
