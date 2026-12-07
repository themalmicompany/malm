import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import type { EvalInterface } from '@malm/eval-contracts';
import { inspectPlugin } from '../../plugins/inspect-plugin.ts';
import type { pluginTreeSchema } from './plugin-inspection.schema.ts';

/** Rebuild the proved tree in a scratch directory and run the ordinary plugin inspection on it. */
export const inspectPluginTree = async (
  tree: z.infer<typeof pluginTreeSchema>,
  target: Extract<EvalInterface, { kind: 'plugin' }>,
) => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-tree-'));
  try {
    for (const entry of tree.entries) {
      const parts = entry.path.split('/');
      if (
        parts.some((part) => part === '' || part === '.' || part === '..') ||
        entry.path.includes('\0')
      ) {
        throw new Error('Plugin package contains an invalid path.');
      }
      const path = join(root, entry.path);
      if (entry.kind === 'directory') {
        await mkdir(path, { recursive: true });
      } else {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, entry.content ?? '');
      }
    }
    return await inspectPlugin(root, target);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
