import { ApiError, parseJson } from '@malm/contracts';
import type { z } from 'zod';
import { oauthStateSchema, oauthWireStateSchema } from './connections.schema.ts';
import type { ConnectionCipher } from './encryption.ts';
import { denied } from './oauth-errors.ts';

type CallbackState = z.infer<typeof oauthStateSchema>;
/** Callback state is sealed under a fixed scope that no connection row uses. */
const callbackScope = { org_id: 'oauth', id: 'callback', revision: 1 };

/** Seal the browser callback state so the public callback can trust it. */
export const sealCallbackState = (cipher: ConnectionCipher, state: CallbackState) =>
  Buffer.from(
    JSON.stringify(
      cipher.encrypt(
        JSON.stringify(state),
        callbackScope.org_id,
        callbackScope.id,
        callbackScope.revision,
      ),
    ),
  ).toString('base64url');

const openCallbackState = (
  cipher: ConnectionCipher,
  wire: z.infer<typeof oauthWireStateSchema>,
) => {
  try {
    const plaintext = cipher.decrypt({ ...wire, ...callbackScope });
    return oauthStateSchema.parse(parseJson(plaintext));
  } catch (error) {
    // decrypt maps every failure, including a tampered auth tag, to
    // CONNECTION_KEY_UNAVAILABLE; only a parse failure is a denial.
    if (error instanceof ApiError) {
      throw error;
    }
    throw denied();
  }
};
export const decodeCallbackState = (cipher: ConnectionCipher, value: string) => {
  if (value.length > 16384) {
    throw denied();
  }
  const wire = oauthWireStateSchema.parse(
    parseJson(Buffer.from(value, 'base64url').toString('utf8')),
  );
  const state = openCallbackState(cipher, wire);
  if (state.expires_at < Date.now()) {
    throw denied('CONNECTION_CONSENT_EXPIRED');
  }
  return state;
};
