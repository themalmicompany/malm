import { access, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { EvalConfig } from '@malm/eval-contracts';
import { ensureRuntimeImage } from '../runtime/build-image.ts';
import { runBuildCommand } from '../runtime/run-build-command.ts';
import { buildProject } from '../projects/build-project.ts';
import { preparePlugin } from '../plugins/prepare-plugin.ts';

import { executePreparationDocker as execute } from '../docker/runner.ts';

export const prepareGitRepository = async (input: {
  config: EvalConfig;
  environment?: NodeJS.ProcessEnv;
  preparationDirectory: string;
}) => {
  const { config, preparationDirectory: directory } = input;
  const source = config.source;
  if (source?.kind !== 'git-repository') {
    throw new Error('Expected a Git repository source.');
  }
  const base = await ensureRuntimeImage(config, directory);
  const checkout = join(directory, 'checkout');
  await mkdir(checkout, { mode: 0o700 });
  // Fetch inside Docker with no host Git config, credentials or SSH agent. Arguments are not shell interpolation.
  const args = [
    'run',
    '--rm',
    '--user',
    '0',
    '--env',
    'HOME=/tmp',
    '--env',
    'GIT_CONFIG_NOSYSTEM=1',
    '--env',
    'GIT_TERMINAL_PROMPT=0',
    '--env',
    'GIT_LFS_SKIP_SMUDGE=1',
    '--volume',
    `${checkout}:/checkout`,
    '--workdir',
    '/checkout',
    '--entrypoint',
    'sh',
    base.image_id,
  ];
  await runBuildCommand(
    'docker',
    [
      ...args,
      '-eu',
      '-c',
      'git init .; git -c protocol.file.allow=never -c protocol.ext.allow=never fetch --depth=1 "$1" "$2"; git -c advice.detachedHead=false checkout --detach FETCH_HEAD',
      'fetch-project',
      source.url,
      source.revision,
    ],
    join(directory, 'git-fetch.log'),
  );
  const revision = await execute([...args, '-c', 'git rev-parse HEAD']);
  if (revision.stdout.trim() !== source.revision) {
    throw new Error(
      'Fetched Git commit does not match source.revision. No candidate was built. Use the exact public commit ID and retry setup.',
    );
  }
  if (
    await access(join(checkout, '.gitmodules')).then(
      () => true,
      () => false,
    )
  ) {
    throw new Error(
      'Git submodules are not supported. Provide a self-contained repository with the required files committed.',
    );
  }
  let project = checkout;
  for (const segment of source.directory?.split('/') ?? []) {
    project = join(project, segment);
    const info = await lstat(project);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(
        'source.directory must select a real directory inside the checked-out repository, not a symlink.',
      );
    }
  }
  if (config.interface.kind === 'plugin') {
    return preparePlugin({
      config,
      preparationDirectory: directory,
      projectDirectory: project,
      commit: revision.stdout.trim(),
    });
  }
  return buildProject({
    ...(input.environment ? { environment: input.environment } : {}),
    config,
    preparationDirectory: directory,
    projectDirectory: project,
    commit: revision.stdout.trim(),
  });
};
