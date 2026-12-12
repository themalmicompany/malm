import { apiKeySchema } from '../api-client/account.schema.ts';
import { ApiHttpError, readIdentity } from '../api-client/client.ts';
import { readServerApiKey } from './api-key-file.ts';
import { serverOrigin } from './lifecycle/names.ts';

export type SavedKeyState = 'accepted' | 'refused' | 'inactive';

/**
 * Refused for a missing, malformed or refused key (expired, deleted, or a
 * rebuilt database); inactive for a suspended organization. `up` reads this
 * before it decides whether the first admin still needs creating.
 */
export const savedKeyState = async (port: number): Promise<SavedKeyState> => {
  const key = await readServerApiKey();
  if (key === undefined || !apiKeySchema.safeParse(key).success) {
    return 'refused';
  }
  try {
    await readIdentity(serverOrigin(port), key);
    return 'accepted';
  } catch (error) {
    if (error instanceof ApiHttpError && error.status === 401) {
      return 'refused';
    }
    if (error instanceof ApiHttpError && error.code === 'ORG_SUSPENDED') {
      return 'inactive';
    }
    throw error;
  }
};

/** The password is shown once, so a finished install says how to start over instead. */
export const passwordNotShown = [
  'The admin already has a password, and Malm cannot show it again. If you lost it, run malm server reset.',
];
