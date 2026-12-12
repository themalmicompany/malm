import { credentialsPayloadSchema, keyFileSchema } from './secrets.schema.ts';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { ApiError, parseJson } from '@malm/contracts';

const context = (org: string, id: string, revision: number) =>
  Buffer.from(JSON.stringify([org, id, revision]));
/**
 * The one 503 for every secret-key failure: an unconfigured or unreadable
 * key file, an unknown key id, and a ciphertext that fails to authenticate.
 * A single code and message lets a controller retry treat each case identically.
 */
export const secretKeyUnavailable = () =>
  new ApiError(
    503,
    'SECRET_KEY_UNAVAILABLE',
    'Secret encryption is unavailable. Restore the configured key file; do not replace the key or resubmit work.',
  );
export type SecretCipher = ReturnType<typeof secretCipher>;
type SecretRow = {
  org_id: string;
  id: string;
  revision: number;
  key_id: string;
  encrypted_token: string;
};
export const secretCipher = (input: unknown) => {
  const config = keyFileSchema.parse(input);
  const activeKey = Object.hasOwn(config.keys, config.active)
    ? config.keys[config.active]
    : undefined;
  if (!activeKey) {
    throw secretKeyUnavailable();
  }
  return {
    encrypt: (token: string, scope: Pick<SecretRow, 'org_id' | 'id' | 'revision'>) => {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', Buffer.from(activeKey, 'hex'), nonce);
      cipher.setAAD(context(scope.org_id, scope.id, scope.revision));
      const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
      return {
        key_id: config.active,
        encrypted_token: Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64'),
      };
    },
    decrypt: (row: SecretRow) => {
      try {
        const key = config.keys[row.key_id];
        if (!key) {
          throw secretKeyUnavailable();
        }
        const data = Buffer.from(row.encrypted_token, 'base64');
        const cipher = createDecipheriv(
          'aes-256-gcm',
          Buffer.from(key, 'hex'),
          data.subarray(0, 12),
        );
        cipher.setAAD(context(row.org_id, row.id, row.revision));
        cipher.setAuthTag(data.subarray(12, 28));
        return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
      } catch {
        throw secretKeyUnavailable();
      }
    },
  };
};

/**
 * Decrypt a secret row into its credentials payload. Decrypt and key
 * failures propagate unchanged as `SECRET_KEY_UNAVAILABLE`; a plaintext
 * that is not the expected payload shape becomes a fixed error that never
 * echoes the input, so no secret value can reach a log, stack or Zod detail.
 */
export const readCredentialsPayload = (cipher: SecretCipher, row: SecretRow) => {
  const plaintext = cipher.decrypt(row);
  try {
    return credentialsPayloadSchema.parse(parseJson(plaintext));
  } catch {
    throw new Error('The stored secret payload is unreadable.');
  }
};

/** An absent setting disables secrets; a configured but unsafe key file fails startup. */
export const loadSecretCipher = async (path?: string) => {
  if (!path) {
    return undefined;
  }
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 16384 || stat.mode & 0o077) {
        throw secretKeyUnavailable();
      }
      return secretCipher(parseJson(await file.readFile('utf8')));
    } finally {
      await file.close();
    }
  } catch {
    throw secretKeyUnavailable();
  }
};
