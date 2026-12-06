import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { z } from 'zod';

import { setupLifecycle } from '../skills/skill-lifecycle.ts';
import type { workspaceLayoutSchema } from './workspace-layout.schema.ts';

export const WORKSPACE_CONFIG_FILENAME = 'malm.json';
export const WORKSPACE_METADATA_DIRECTORY = '.malm';

export type WorkspaceLayout = z.infer<typeof workspaceLayoutSchema>;

/** Return every owned workspace path from one repository root. */
export const workspaceLayout = (root: string): WorkspaceLayout => {
  const repository = resolve(root);
  const metadata = join(repository, WORKSPACE_METADATA_DIRECTORY);
  const evaluation = join(metadata, 'evaluations');
  return {
    root: repository,
    metadata,
    config: join(metadata, WORKSPACE_CONFIG_FILENAME),
    evaluation: {
      root: evaluation,
      work: join(evaluation, 'work'),
      named: (name) => join(evaluation, name),
    },
    skills: join(repository, '.agents/skills'),
  };
};

/** Local-only workspace metadata; the eval lock itself is committed. */
export const prepareWorkspace = async (root: string, packageRoot: string): Promise<void> => {
  const metadata = workspaceLayout(root).metadata;
  await mkdir(metadata, { recursive: true, mode: 0o700 });
  await setupLifecycle(root, packageRoot);
};
