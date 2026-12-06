import { credentialsPayloadSchema, keyFileSchema } from './connections.schema.ts';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { ApiError } from '@malm/contracts';

const context = (org: string, id: string, revision: number) =>
  Buffer.from(JSON.stringify([org, id, revision]));
/**
 * The one 503 for every connection-key failure: an unconfigured or unreadable
 * key file, an unknown key id, and a ciphertext that fails to authenticate.
 * A single code and message lets a controller retry treat each case identically.
 */
export const connectionKeyUnavailable = () =>
  new ApiError(
    503,
    'CONNECTION_KEY_UNAVAILABLE',
    'Connection encryption is unavailable. Restore the configured key file; do not replace the key or resubmit work.',
  );
export type ConnectionCipher = ReturnType<typeof connectionCipher>;
type ConnectionRow = {
  org_id: string;
  id: string;
  revision: number;
  key_id: string;
  encrypted_token: string;
};
export const connectionCipher = (input: unknown) => {
  const config = keyFileSchema.parse(input);
  const activeKey = Object.hasOwn(config.keys, config.active)
    ? config.keys[config.active]
    : undefined;
  if (!activeKey) {
    throw connectionKeyUnavailable();
  }
  return {
    encrypt: (token: string, org: string, id: string, revision: number) => {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', Buffer.from(activeKey, 'hex'), nonce);
      cipher.setAAD(context(org, id, revision));
      const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
      return {
        key_id: config.active,
        encrypted_token: Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64'),
      };
    },
    decrypt: (row: ConnectionRow) => {
      try {
        const key = config.keys[row.key_id];
        if (!key) {
          throw connectionKeyUnavailable();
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
        throw connectionKeyUnavailable();
      }
    },
  };
};

/**
 * Decrypt a connection row into its credentials payload. Decrypt and key
 * failures propagate unchanged as `CONNECTION_KEY_UNAVAILABLE`; a plaintext
 * that is not the expected payload shape becomes a fixed error that never
 * echoes the input, so no secret value can reach a log, stack or Zod detail.
 */
export const readCredentialsPayload = (cipher: ConnectionCipher, row: ConnectionRow) => {
  const plaintext = cipher.decrypt(row);
  try {
    return credentialsPayloadSchema.parse(JSON.parse(plaintext));
  } catch {
    throw new Error('The stored connection payload is unreadable.');
  }
};

/** An absent setting disables connections; a configured but unsafe key file fails startup. */
export const loadConnectionCipher = async (path?: string) => {
  if (!path) {
    return undefined;
  }
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 16384 || stat.mode & 0o077) {
        throw connectionKeyUnavailable();
      }
      return connectionCipher(JSON.parse(await file.readFile('utf8')));
    } finally {
      await file.close();
    }
  } catch {
    throw connectionKeyUnavailable();
  }
};
