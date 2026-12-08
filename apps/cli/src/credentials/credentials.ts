import type { AsyncEntry } from '@napi-rs/keyring';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { parseJson } from '@malm/contracts';
import { errorCode } from '@malm/os-compat';

import { cliErrors } from '../errors.ts';
import { writeFileAtomic } from '../files.ts';
import { formatJson } from '../json.ts';
import { malmHome } from '../home.ts';
import type { codingClientCredentialSchema } from './credentials.schema.ts';
import { profileIndexSchema } from './credentials.schema.ts';

const profileEntry = async (profile: string): Promise<AsyncEntry> => {
  if (!profile) {
    throw cliErrors.invalidArguments('Credential profile name is invalid.');
  }
  const { AsyncEntry } = await import('@napi-rs/keyring');
  return new AsyncEntry('malm-cli-profile', profile);
};

const profileIndexPath = () => join(malmHome(), 'credentials/profiles.json');

const profileNames = async (): Promise<string[]> => {
  return readFile(profileIndexPath(), 'utf8')
    .then(parseJson)
    .then((value) => profileIndexSchema.safeParse(value))
    .then((result) => (result.success ? result.data : []))
    .catch(() => []);
};

const saveProfileNames = async (names: string[]): Promise<void> => {
  await writeFileAtomic(profileIndexPath(), formatJson([...new Set(names)].sort()));
};

/** List saved profile names without reading their secret values. */
export const listCredentialProfiles = (): Promise<string[]> => {
  return profileNames();
};

const boundedStore = async <T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, 2_000);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timeout);
  }
};

/** The native error's code or name only; its message could carry secret data. */
const causeOf = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return 'UnknownError';
  }
  return errorCode(error) ?? error.name;
};

/** Read one explicitly named profile with a finite native-store deadline. */
export const readCredentialProfile = async (profile: string): Promise<CodingClientCredential> => {
  try {
    const value = await boundedStore(async (signal) =>
      (await profileEntry(profile)).getPassword(signal),
    );
    return value
      ? { status: 'available', source: 'credential_store', value }
      : { status: 'missing' };
  } catch (error) {
    return { status: 'unavailable', cause: causeOf(error) };
  }
};

/** Save one named profile only after a command has explicitly requested persistence. */
export const writeCredentialProfile = async (profile: string, value: string): Promise<void> => {
  if (!value.trim()) {
    throw cliErrors.invalidArguments('Credential cannot be empty.');
  }
  try {
    const entry = await profileEntry(profile);
    const previous = await boundedStore((signal) => entry.getPassword(signal));
    await boundedStore((signal) => entry.setPassword(value, signal));
    try {
      await saveProfileNames([...(await profileNames()), profile]);
    } catch (error) {
      if (previous === null) {
        await boundedStore((signal) => entry.deletePassword(signal));
      } else {
        await boundedStore((signal) => entry.setPassword(previous, signal));
      }
      throw error;
    }
  } catch (error) {
    throw cliErrors.credentialStoreUnavailable(causeOf(error));
  }
};

/** Prove the native store works with a harmless entry, so login fails before the browser step. */
export const assertCredentialStoreUsable = async (): Promise<void> => {
  try {
    // A unique name never touches a real profile and cannot race another login.
    const entry = await profileEntry(`login-probe-${randomUUID()}`);
    await boundedStore((signal) => entry.setPassword('probe', signal));
    await boundedStore((signal) => entry.deletePassword(signal));
  } catch (error) {
    throw cliErrors.credentialStoreUnavailable(causeOf(error));
  }
};

/** Remove one exact named profile without affecting any other account. */
export const removeCredentialProfile = async (profile: string): Promise<boolean> => {
  try {
    const removed = await boundedStore(async (signal) =>
      (await profileEntry(profile)).deletePassword(signal),
    );
    await saveProfileNames((await profileNames()).filter((name) => name !== profile));
    return removed;
  } catch (error) {
    throw cliErrors.credentialStoreUnavailable(causeOf(error));
  }
};

export type CodingClientCredential = z.infer<typeof codingClientCredentialSchema>;
