import { constants } from 'node:fs';
import { open, readFile, readdir, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import type { runPreparationBuild } from './probe-build.ts';
import type { Recipe } from './recipe.ts';

export const outputRoot = '/builder/outputs';

export type PreparationBuild = Awaited<ReturnType<typeof runPreparationBuild>>;

const hashArtifact = async (file: FileHandle, size: number, signal: AbortSignal) => {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > size) {
      throw new Error('Builder artifact grew after the solve.');
    }
    hash.update(buffer);
  }
  return { hash, bytes };
};

const fact = async (path: string, limit: number, signal: AbortSignal) => {
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size <= 0 || before.size > limit) {
      throw new Error('Unsafe or out-of-budget builder artifact.');
    }
    const { hash, bytes } = await hashArtifact(file, before.size, signal);
    const after = await file.stat();
    if (
      bytes !== before.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw new Error('Builder artifact changed after the solve.');
    }
    return { path: relative(outputRoot, path), sha256: hash.digest('hex'), bytes };
  } finally {
    await file.close();
  }
};

export type BuildArtifacts = {
  archive: Awaited<ReturnType<typeof fact>>;
  probes: Awaited<ReturnType<typeof fact>>[];
};

/** Bind the solved archive and the exact probe inventory the recipe declared, within the disk budget. */
export const readBuildArtifacts = async ({
  build,
  recipe,
  diskBytes,
  signal,
}: {
  build: PreparationBuild;
  recipe: Recipe;
  diskBytes: number;
  signal: AbortSignal;
}): Promise<BuildArtifacts> => {
  const archive = await fact(build.archive, diskBytes, signal);
  const marker = join(build.probesDirectory, 'verified');
  const fileCount = (recipe.files?.length ?? 0) + (recipe.proof ? 1 : 0);
  const names = [
    'verified',
    ...Array.from({ length: fileCount }, (_, index) => `file-${String(index)}`),
  ];
  const entries = await readdir(build.probesDirectory);
  if (entries.length !== names.length || names.some((name) => !entries.includes(name))) {
    throw new Error('Unexpected artifact inventory from the offline solve.');
  }
  const probes = [];
  let remainingBytes = diskBytes - archive.bytes;
  for (const name of names) {
    const probe = await fact(
      join(build.probesDirectory, name),
      Math.min(remainingBytes, 128 * 1024 ** 2),
      signal,
    );
    remainingBytes -= probe.bytes;
    probes.push(probe);
  }
  if ((await readFile(marker, 'utf8')) !== 'verified\n') {
    throw new Error('The offline solve did not verify the candidate.');
  }
  return { archive, probes };
};
