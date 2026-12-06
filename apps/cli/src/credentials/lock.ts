import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { z } from 'zod';
import { parseJson } from '@malm/contracts';
import { errorCode } from '@malm/os-compat';
import { malmHome } from '../home.ts';
import { CliError } from '../errors.ts';
import { refreshLockSchema } from './lock.schema.ts';

const WAIT_MILLISECONDS = 50;
const WAIT_LIMIT_MILLISECONDS = 30_000;
/**
 * Well above a 30 s refresh plus a slow keychain prompt; an older lock outlived its
 * holder even if its pid was reused.
 */
const STALE_AFTER_MILLISECONDS = 300_000;

/** One lock per saved profile, next to the profile index it protects. */
const lockPath = (profile: string) =>
  join(
    malmHome(),
    'credentials',
    `${createHash('sha256').update(profile).digest('hex')}.refresh.lock`,
  );

const lockBusy = () =>
  new CliError({
    code: 'CREDENTIAL_BUSY',
    message: 'Another malm process is already updating this sign-in.',
    hint: 'Wait for it to finish, then retry the command. A lock left by a stopped process clears itself.',
  });

const processIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ESRCH') {
      return false;
    }
    // A process this user cannot signal is still running.
    return errorCode(error) === 'EPERM';
  }
};

const readLock = async (path: string): Promise<z.infer<typeof refreshLockSchema> | undefined> => {
  try {
    return refreshLockSchema.parse(parseJson(await readFile(path, 'utf8')));
  } catch {
    return undefined;
  }
};

/** A lock left by a process that is gone must not block every later refresh. */
const isStale = (record: z.infer<typeof refreshLockSchema>): boolean =>
  !processIsAlive(record.pid) ||
  !(Date.now() - Date.parse(record.created_at) < STALE_AFTER_MILLISECONDS);

/**
 * Removes the lock only if it is still the stale record that was judged: the rename
 * lets one reclaimer win, and a live lock taken by mistake is put back.
 */
const reclaim = async (path: string, stale: string, token: string) => {
  const aside = `${path}.${token}.stale`;
  try {
    await rename(path, aside);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return;
    }
    throw error;
  }
  // shortcut: three-way reclaim races can still leave two holders; rare because only a stopped or 5-minute-old holder is reclaimed. Upgrade to an OS file lock if it ever shows up.
  if ((await readLock(aside))?.token !== stale) {
    await link(aside, path).catch(() => undefined);
  }
  await unlink(aside).catch(() => undefined);
};

/**
 * Publishes the record atomically, so a waiter never observes a half-written lock
 * and mistakes its holder for a stale one.
 */
const createLock = async (path: string, token: string) => {
  const temporary = `${path}.${token}.tmp`;
  await writeFile(
    temporary,
    `${JSON.stringify({ pid: process.pid, created_at: new Date().toISOString(), token })}\n`,
    { flag: 'wx', mode: 0o600 },
  );
  try {
    await link(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
};

/**
 * Serialises one profile's credential update across CLI processes, so two of them
 * cannot spend the same refresh token. The waiter re-reads the profile after it
 * acquires the lock and uses the pair the holder saved.
 */
export const withCredentialProfileLock = async <T>(
  profile: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> => {
  const path = lockPath(profile);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const deadline = Date.now() + WAIT_LIMIT_MILLISECONDS;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await createLock(path, token);
      break;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }
      const record = await readLock(path);
      if (record && isStale(record)) {
        await reclaim(path, record.token, token);
        continue;
      }
      if (Date.now() >= deadline) {
        throw lockBusy();
      }
      await sleep(WAIT_MILLISECONDS, undefined, signal === undefined ? {} : { signal });
    }
  }
  try {
    return await action();
  } finally {
    if ((await readLock(path))?.token === token) {
      await unlink(path).catch(() => undefined);
    }
  }
};
