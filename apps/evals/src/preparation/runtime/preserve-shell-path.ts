import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PreparedEvalRuntime } from '@malm/eval-contracts';

import { executePreparationDocker as execute } from '../docker/runner.ts';
import { imageExists } from './runtime-images.ts';

/** Login shells reset PATH. Restore the source image's installation paths for every agent. */
export const preserveShellPath = async (
  runtime: PreparedEvalRuntime,
  directory: string,
  command: string,
): Promise<PreparedEvalRuntime> => {
  const context = join(directory, 'shell-path');
  const recipe = [
    `FROM ${runtime.image}`,
    'USER root',
    // Capture the final source PATH, including Python virtual environments and native binaries.
    `RUN printf 'export PATH="%s:$PATH"\\n' "$PATH" > /etc/profile.d/malm-candidate-path.sh`,
    'USER malm',
    '',
  ].join('\n');
  const image = `malm-shell-path:${createHash('sha256').update(runtime.image_id).update(recipe).digest('hex')}`;
  if (await imageExists(image)) {
    const inspected = await execute(['image', 'inspect', '--format', '{{.Id}}', image]);
    return checkShellPath({ ...runtime, image, image_id: inspected.stdout.trim() }, command);
  }
  await mkdir(context, { recursive: true });
  await writeFile(join(context, 'Dockerfile'), recipe);
  await execute(['build', '--quiet', '--tag', image, context]);
  const inspected = await execute(['image', 'inspect', '--format', '{{.Id}}', image]);
  const imageId = inspected.stdout.trim();
  return checkShellPath({ ...runtime, image, image_id: imageId }, command);
};

export const checkShellPath = async (runtime: PreparedEvalRuntime, command: string) => {
  for (const shellMode of ['-c', '-lc']) {
    try {
      await execute([
        'run',
        '--rm',
        '--network',
        'none',
        '--user',
        'malm',
        '--entrypoint',
        'sh',
        runtime.image_id,
        shellMode,
        'command -v "$1" >/dev/null',
        'check-command',
        command,
      ]);
    } catch (error) {
      throw new Error(
        `Prepared executable ${command} is unavailable through sh ${shellMode} as user malm in ${runtime.image}. Check the candidate installation and /etc/profile.d/malm-candidate-path.sh, then repeat setup. No prepared candidate was saved.`,
        { cause: error },
      );
    }
  }
  return runtime;
};
