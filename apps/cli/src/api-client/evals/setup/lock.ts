import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliError } from '../../../errors.ts';
import { errorCode } from '@malm/os-compat';
import type { EvalConfigDraft } from '@malm/eval-contracts';
import type { secretPinSchema } from './setup.schema.ts';
import type { z } from 'zod';

export type SecretPin = z.infer<typeof secretPinSchema>;
/** The pinned secrets one lock entry records. */
export type EvaluationPins = {
  secrets: Record<string, SecretPin>;
  observations: Record<string, SecretPin>;
};

/** The committed lock lives beside eval.json under `.malm/`. */
export const evalLockPath = (directory: string) => join(directory, '.malm', 'eval.lock.json');
/** An unfinished setup operation resumes from the sibling named after its configuration. */
export const evalPendingPath = (directory: string, configName: string) =>
  join(directory, '.malm', `${configName}.lock.pending`);

/**
 * Local-only files beside the lock; the lock itself is committed. `*.json.lock`
 * is the write guard beside the committed `eval.lock.json`.
 */
const localOnlyPatterns = ['*.env', '*.lock.pending', '*.tmp', '*.json.lock'];

/** Appends the local-only patterns a pre-existing .gitignore lacks, keeping user lines. */
const appendMissingPatterns = async (path: string) => {
  const existing = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (errorCode(error) === 'ENOENT') {
      return '';
    }
    throw error;
  });
  const present = new Set(existing.split(/\r?\n/u).map((line) => line.trim()));
  const missing = localOnlyPatterns.filter((pattern) => !present.has(pattern));
  if (missing.length === 0) {
    return;
  }
  const separator = existing === '' || existing.endsWith('\n') ? '' : '\n';
  await writeFile(path, `${existing}${separator}${missing.join('\n')}\n`);
};

/**
 * Creates `.malm/` beside the configuration and completes its local-only
 * .gitignore. The lock is committed, so setup adds any missing ignore patterns
 * and keeps the user's lines instead of replacing the file.
 */
export const prepareLockDirectory = async (directory: string) => {
  const metadata = join(directory, '.malm');
  await mkdir(metadata, { recursive: true, mode: 0o700 });
  await appendMissingPatterns(join(metadata, '.gitignore'));
};

/** How long a concurrent writer waits for the exclusive guard before giving up. */
const lockWaitMilliseconds = 10_000;
const lockRetryMilliseconds = 20;

/** Whole seconds since the guard was created, or null once it is gone. */
const guardAgeSeconds = async (guard: string) => {
  const metadata = await stat(guard).catch(() => null);
  return metadata === null ? null : Math.round((Date.now() - metadata.mtimeMs) / 1_000);
};

/**
 * Creates the guard beside the lock. Only the process that creates the guard
 * removes it: no contender renames, links or deletes another process's guard,
 * because a takeover cannot tell a crashed guard from a live one without a race.
 * A guard that stays for the whole wait is reported, never removed.
 */
const acquireGuard = async (guard: string) => {
  const deadline = Date.now() + lockWaitMilliseconds;
  for (;;) {
    try {
      return await open(guard, 'wx');
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }
    }
    const age = await guardAgeSeconds(guard);
    if (age === null) {
      // The holder finished between the failed open and the stat; try again now.
      continue;
    }
    if (Date.now() >= deadline) {
      throw new CliError({
        code: 'SETUP_LOCKED',
        message: 'Another `malm eval setup` may be running.',
        hint: `If none is, delete ${guard} and retry; the guard is ${String(age)} seconds old.`,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, lockRetryMilliseconds));
  }
};

/**
 * Serializes a read-modify-write of the committed lock with an exclusive guard
 * file beside it. The guard this process created is always removed; another
 * process's guard is left for its owner.
 */
export const withEvaluationLock = async <T>(lockPath: string, action: () => Promise<T>) => {
  const guard = `${lockPath}.lock`;
  const handle = await acquireGuard(guard);
  try {
    return await action();
  } finally {
    try {
      await handle.close();
    } finally {
      await rm(guard, { force: true });
    }
  }
};

/** A pin applies only while the authored secret and field still match it. */
const matchesAuthoredReference = (pin: SecretPin, reference: { name: string; field: string }) =>
  pin.name === reference.name && pin.field === reference.field;

/**
 * Merges the recorded secret pins back into an authored config so the request
 * body carries the same id/revision the server stored. A pin whose authored
 * secret or field changed is skipped, so an edit to eval.json never reuses a
 * stale id from another secret.
 */
export const applyConnectionPins = (
  config: EvalConfigDraft,
  pins: EvaluationPins,
): EvalConfigDraft => {
  let env = config.env;
  if (env !== undefined) {
    env = { ...env };
    for (const [name, ref] of Object.entries(env)) {
      if (ref.kind !== 'secret') {
        continue;
      }
      const pin = pins.secrets[name];
      if (pin && matchesAuthoredReference(pin, ref)) {
        env[name] = { ...ref, id: pin.id, revision: pin.revision };
      }
    }
  }
  const scenarios = config.scenarios.map((scenario) => {
    const reference = scenario.observation?.read_secret;
    if (!scenario.observation || !reference) {
      return scenario;
    }
    const pin = pins.observations[scenario.id];
    if (!pin || !matchesAuthoredReference(pin, reference)) {
      return scenario;
    }
    return {
      ...scenario,
      observation: {
        ...scenario.observation,
        read_secret: { ...reference, id: pin.id, revision: pin.revision },
      },
    };
  });
  return { ...config, ...(env === undefined ? {} : { env }), scenarios };
};

const envPins = (config: EvalConfigDraft) => {
  const secrets: Record<string, SecretPin> = {};
  for (const [name, ref] of Object.entries(config.env ?? {})) {
    if (ref.kind === 'secret' && ref.id !== undefined && ref.revision !== undefined) {
      secrets[name] = { name: ref.name, field: ref.field, id: ref.id, revision: ref.revision };
    }
  }
  return secrets;
};

const observationPins = (config: EvalConfigDraft) => {
  const observations: Record<string, SecretPin> = {};
  for (const scenario of config.scenarios) {
    const ref = scenario.observation?.read_secret;
    if (ref && ref.id !== undefined && ref.revision !== undefined) {
      observations[scenario.id] = {
        name: ref.name,
        field: ref.field,
        id: ref.id,
        revision: ref.revision,
      };
    }
  }
  return observations;
};

/** Reads the secret pins back out of a pinned config for the lock file. */
export const extractSecretPins = (config: EvalConfigDraft): EvaluationPins => ({
  secrets: envPins(config),
  observations: observationPins(config),
});
