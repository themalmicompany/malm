import { ApiError, parseJson } from '@malm/contracts';
import type { z } from 'zod';
import { oauthStateSchema, oauthWireStateSchema } from './secrets.schema.ts';
import type { SecretCipher } from './encryption.ts';
import { denied } from './oauth-errors.ts';

type CallbackState = z.infer<typeof oauthStateSchema>;
/** Callback state is sealed under a fixed scope that no secret row uses. */
const callbackScope = { org_id: 'oauth', id: 'callback', revision: 1 };

/** Seal the browser callback state so the public callback can trust it. */
export const sealCallbackState = (cipher: SecretCipher, state: CallbackState) =>
  Buffer.from(
    JSON.stringify(
      cipher.encrypt(JSON.stringify(state), {
        org_id: callbackScope.org_id,
        id: callbackScope.id,
        revision: callbackScope.revision,
      }),
    ),
  ).toString('base64url');

const openCallbackState = (cipher: SecretCipher, wire: z.infer<typeof oauthWireStateSchema>) => {
  try {
    const plaintext = cipher.decrypt({ ...wire, ...callbackScope });
    return oauthStateSchema.parse(parseJson(plaintext));
  } catch (error) {
    // decrypt maps every failure, including a tampered auth tag, to
    // SECRET_KEY_UNAVAILABLE; only a parse failure is a denial.
    if (error instanceof ApiError) {
      throw error;
    }
    throw denied();
  }
};
export const decodeCallbackState = (cipher: SecretCipher, value: string) => {
  if (value.length > 16384) {
    throw denied();
  }
  const wire = oauthWireStateSchema.parse(
    parseJson(Buffer.from(value, 'base64url').toString('utf8')),
  );
  const state = openCallbackState(cipher, wire);
  if (state.expires_at < Date.now()) {
    throw denied('SECRET_CONSENT_EXPIRED');
  }
  return state;
};
