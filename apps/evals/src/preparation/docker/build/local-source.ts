import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, open, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseJson } from '@malm/contracts';
import {
  preparationLocalSourceBytesLimit,
  preparationPluginFolderSchema,
} from '@malm/eval-contracts';
import { snapshotProject } from '../../projects/snapshot-project.ts';
import { PreparationPodError } from '../../pod-mode.ts';
import { inspectLinuxExecutable } from '../../sources/native-executable/inspect-linux-executable.ts';

type ExpectedLocalSource = { sha256: string; bytes: number };

const localSourceInvalid = (message: string) =>
  new PreparationPodError('PREPARATION_LOCAL_SOURCE_INVALID', message);

const openLocalSource = (sourcePath: string) =>
  open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw localSourceInvalid(
      'The builder did not receive the streamed local executable. Retry preparation; report this failure if it repeats.',
    );
  });

const readVerifiedBody = async (file: FileHandle, expected: ExpectedLocalSource) => {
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
  return body;
};

const inspectExecutable = (body: Buffer, platform: 'linux/arm64' | 'linux/amd64') => {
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
};

/**
 * Re-read the controller-streamed local executable inside the builder and bind it
 * to the request: a regular single-link file whose size and sha256 match the
 * controller's verified upload, and whose ELF header targets the requested
 * platform. The bytes are returned once so the recipe copies exactly what it
 * checked into the build context, together with the ELF interpreter (absent
 * for a static binary) that decides whether the loader probe must run.
 */
export const readBuilderLocalSource = async ({
  sourcePath,
  expected,
  platform,
  signal,
}: {
  sourcePath: string;
  expected: ExpectedLocalSource;
  /** Omitted for a plugin folder bundle, which is data rather than an executable. */
  platform: 'linux/arm64' | 'linux/amd64' | undefined;
  signal: AbortSignal;
}): Promise<{ body: Buffer; interpreter?: string }> => {
  signal.throwIfAborted();
  if (expected.bytes > preparationLocalSourceBytesLimit) {
    throw new PreparationPodError(
      'PREPARATION_LOCAL_SOURCE_TOO_LARGE',
      `The local executable exceeds the ${String(preparationLocalSourceBytesLimit / 1024 ** 2)} MiB limit.`,
    );
  }
  const file = await openLocalSource(sourcePath);
  try {
    const body = await readVerifiedBody(file, expected);
    return platform ? inspectExecutable(body, platform) : { body };
  } finally {
    await file.close();
  }
};

/**
 * Write a controller-streamed plugin folder bundle into `directory/files` through the
 * same snapshot a Git plugin uses, and record its digest at `directory/sha256`.
 */
export const stagePluginFolder = async (body: Buffer, directory: string) => {
  const bundle = preparationPluginFolderSchema.parse(parseJson(body.toString('utf8')));
  const raw = join(directory, 'raw');
  for (const file of bundle.files) {
    // inputPathSchema refuses absolute paths, empty and dot segments, so the target stays inside raw.
    const target = join(raw, file.path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, Buffer.from(file.content, 'base64'), {
      flag: 'wx',
      mode: file.executable ? 0o755 : 0o644,
    });
  }
  const { sha256 } = await snapshotProject(raw, undefined, join(directory, 'files'));
  await rm(raw, { recursive: true, force: true });
  await writeFile(join(directory, 'sha256'), sha256 + '\n', { flag: 'wx', mode: 0o644 });
  return sha256;
};
