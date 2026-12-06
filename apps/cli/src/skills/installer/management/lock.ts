import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { parseJson } from '@malm/contracts';
import type { RuntimeValue } from '@malm/contracts';
import { containedPath, SkillInstallerError, manifestFilename } from '../manifest.ts';
import { lockRecordSchema } from './lock.schema.ts';
import type { mutationLockSchema } from './lock.schema.ts';
import type { z } from 'zod';
import { errorCode } from '@malm/os-compat';

type LockRecord = z.infer<typeof lockRecordSchema>;

export type MutationLock = z.infer<typeof mutationLockSchema>;

function lockFilename(binary: string): string {
  return manifestFilename(binary).replace('-managed.json', '-install.lock');
}

function parseLock(value: RuntimeValue): LockRecord | undefined {
  const result = lockRecordSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ESRCH') {
      return false;
    }
    if (code === 'EPERM') {
      return true;
    }
    throw error;
  }
}

async function readLock(path: string): Promise<LockRecord | null | undefined> {
  try {
    return parseLock(parseJson(await readFile(path, 'utf8')));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    return undefined;
  }
}

export async function acquireMutationLock(root: string, binary: string): Promise<MutationLock> {
  await mkdir(root, { recursive: true });
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new SkillInstallerError(
      'SKILL_PATH_UNSAFE',
      'Skill destination must be a regular directory',
      'Choose a destination that is not a symbolic link.',
    );
  }
  const path = containedPath(root, lockFilename(binary));
  const token = randomUUID();
  const record: LockRecord = { pid: process.pid, created_at: new Date().toISOString(), token };

  for (;;) {
    let created = false;
    try {
      const handle = await open(path, 'wx', 0o600);
      created = true;
      try {
        await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if (created) {
        await unlink(path).catch(() => undefined);
      }
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }
      const current = await readLock(path);
      if (current === null) {
        continue;
      }
      if (!current || processIsAlive(current.pid)) {
        throw new SkillInstallerError(
          'SKILL_INSTALLATION_BUSY',
          'Another Skill installation is already running',
          'Wait for it to finish, then retry setup.',
        );
      }
      const stalePath = `${path}.${token}.stale`;
      try {
        await rename(path, stalePath);
        await unlink(stalePath);
      } catch (claimError) {
        if (errorCode(claimError) !== 'ENOENT') {
          throw claimError;
        }
      }
    }
  }

  const prefixes = [`.${binary}-stage-`, `.${binary}-backup-`];
  const staleEntries = (await readdir(root)).filter((name) =>
    prefixes.some((prefix) => name.startsWith(prefix)),
  );

  return {
    staleEntries,
    async release() {
      const current = await readLock(path);
      if (current?.token === token) {
        await unlink(path).catch(() => undefined);
      }
    },
  };
}
