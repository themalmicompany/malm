import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { preparationLocalSourceBytesLimit } from '@malm/eval-contracts';
import { PreparationPodError } from '../../pod-mode.ts';
import { inspectLinuxExecutable } from '../../sources/native-executable/inspect-linux-executable.ts';

const localSourceInvalid = (message: string) =>
  new PreparationPodError('PREPARATION_LOCAL_SOURCE_INVALID', message);

/**
 * Re-read the controller-streamed local executable inside the builder and bind it
 * to the request: a regular single-link file whose size and sha256 match the
 * controller's verified upload, and whose ELF header targets the requested
 * platform. The bytes are returned once so the recipe copies exactly what it
 * checked into the build context, together with the ELF interpreter (absent
 * for a static binary) that decides whether the loader probe must run.
 */
export const readBuilderLocalSource = async (
  sourcePath: string,
  expected: { sha256: string; bytes: number },
  platform: 'linux/arm64' | 'linux/amd64',
  signal: AbortSignal,
): Promise<{ body: Buffer; interpreter?: string }> => {
  signal.throwIfAborted();
  if (expected.bytes > preparationLocalSourceBytesLimit) {
    throw new PreparationPodError(
      'PREPARATION_LOCAL_SOURCE_TOO_LARGE',
      `The local executable exceeds the ${String(preparationLocalSourceBytesLimit / 1024 ** 2)} MiB limit.`,
    );
  }
  const file = await open(
    sourcePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => {
    throw localSourceInvalid(
      'The builder did not receive the streamed local executable. Retry preparation; report this failure if it repeats.',
    );
  });
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1) {
      throw localSourceInvalid(
        'The streamed local executable is not a regular single-link file. Retry preparation.',
      );
    }
    if (before.size !== expected.bytes) {
      throw localSourceInvalid(
        'The streamed local executable size differs from the verified upload. Preparation stopped before installing it.',
      );
    }
    const body = await file.readFile();
    const after = await file.stat();
    if (
      before.ino !== after.ino ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      createHash('sha256').update(body).digest('hex') !== expected.sha256
    ) {
      throw localSourceInvalid(
        'The streamed local executable bytes differ from the verified upload. Preparation stopped before installing them.',
      );
    }
    try {
      const inspection = inspectLinuxExecutable(body, platform);
      return inspection.interpreter ? { body, interpreter: inspection.interpreter } : { body };
    } catch (error) {
      throw localSourceInvalid(
        error instanceof Error
          ? error.message
          : 'The local executable is not a supported Linux binary.',
      );
    }
  } finally {
    await file.close();
  }
};
