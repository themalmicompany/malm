import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { z } from 'zod';
import { enoentErrorSchema } from './read-evidence-file.schema.ts';
import type { evidenceSourceSchema } from './read-evidence-file.schema.ts';

export type EvidenceSource<T> = z.infer<ReturnType<typeof evidenceSourceSchema<z.ZodType<T>>>>;

export const resolveEvidencePath = async (
  executionDirectory: string,
  path: string,
): Promise<string> => {
  const root = await realpath(executionDirectory);
  if (isAbsolute(path)) {
    throw new Error('outside_run');
  }
  const lexical = relative(root, resolve(root, path));
  if (lexical === '..' || lexical.startsWith(`..${sep}`)) {
    throw new Error('outside_run');
  }
  const target = await realpath(resolve(root, path));
  const resolved = relative(root, target);
  if (resolved === '..' || resolved.startsWith(`..${sep}`) || isAbsolute(resolved)) {
    throw new Error('outside_run');
  }
  return target;
};

/** Private evidence bytes: callers must not print raw artifacts as safe CLI diagnostics. */
export const readArtifact = async (
  executionDirectory: string,
  path: string,
  active = false,
): Promise<EvidenceSource<Buffer>> => {
  try {
    const target = await resolveEvidencePath(executionDirectory, path);
    if (!(await stat(target)).isFile()) {
      return { status: 'unavailable', path, reason: 'not_file' };
    }
    return { status: 'available', path, data: await readFile(target) };
  } catch (error) {
    if (error instanceof Error && error.message === 'outside_run') {
      return { status: 'unavailable', path, reason: 'outside_run' };
    }
    const missing = enoentErrorSchema.safeParse(error).success;
    return {
      status: active && missing ? 'pending' : 'unavailable',
      path,
      reason: missing ? 'missing' : 'unreadable',
    };
  }
};

export const readEvidenceJson = async <T>(
  executionDirectory: string,
  path: string,
  schema: z.ZodType<T>,
  active: boolean,
): Promise<EvidenceSource<T>> => {
  const source = await readArtifact(executionDirectory, path, active);
  if (source.status !== 'available') {
    return source;
  }
  try {
    return {
      status: 'available',
      path,
      data: schema.parse(JSON.parse(source.data.toString('utf8'))),
    };
  } catch {
    return { status: active ? 'pending' : 'unavailable', path, reason: 'invalid' };
  }
};
