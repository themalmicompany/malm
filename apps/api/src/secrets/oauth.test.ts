import { inspect } from 'node:util';
import { expect, test } from 'vitest';
import { ApiError } from '@malm/contracts';
import { secretCipher } from './encryption.ts';
import { secretOAuth } from './oauth.ts';

// At most 20 characters: a shorter marker stays inside any truncation window.
const MARKER = 'OAUTH-MARKER-7f3';
const makeCipher = () => secretCipher({ active: 'a', keys: { a: '11'.repeat(32) } });
const encodeState = (
  cipher: ReturnType<typeof secretCipher>,
  plaintext: string,
  keyId?: string,
) => {
  const encrypted = cipher.encrypt(plaintext, { org_id: 'oauth', id: 'callback', revision: 1 });
  return Buffer.from(
    JSON.stringify({
      key_id: keyId ?? encrypted.key_id,
      encrypted_token: encrypted.encrypted_token,
    }),
  ).toString('base64url');
};
const errorTexts = (error: unknown): string[] => {
  if (!(error instanceof Error)) {
    throw new Error('expected an Error');
  }
  return [String(error), error.message, error.stack ?? '', inspect(error, { depth: 10 })];
};
const statusAndCode = (error: unknown): { status: number; code: string } => {
  if (!(error instanceof ApiError)) {
    throw new Error('expected an ApiError');
  }
  return { status: error.status, code: error.code };
};

test('an OAuth callback state that decrypts to non-JSON is denied and never leaks the plaintext', () => {
  const cipher = makeCipher();
  const service = secretOAuth(cipher);
  const state = encodeState(cipher, `not-json:${MARKER}`);
  let error: unknown;
  try {
    service.decodeState(state);
  } catch (caught) {
    error = caught;
  }
  expect(statusAndCode(error)).toStrictEqual({
    status: 409,
    code: 'SECRET_AUTHORIZATION_FAILED',
  });
  for (const text of errorTexts(error)) {
    expect(text).not.toContain(MARKER);
  }
});

test('an OAuth callback state that decrypts to a non-state shape is denied and never leaks the marker', () => {
  const cipher = makeCipher();
  const service = secretOAuth(cipher);
  // The marker is both an unrecognized key and its value, so a raw Zod error
  // would echo it; decodeState must replace that with the fixed denial.
  const state = encodeState(cipher, JSON.stringify({ [MARKER]: MARKER }));
  let error: unknown;
  try {
    service.decodeState(state);
  } catch (caught) {
    error = caught;
  }
  expect(statusAndCode(error)).toStrictEqual({
    status: 409,
    code: 'SECRET_AUTHORIZATION_FAILED',
  });
  for (const text of errorTexts(error)) {
    expect(text).not.toContain(MARKER);
  }
});

test('an OAuth callback state encrypted under an unknown key id rethrows SECRET_KEY_UNAVAILABLE', () => {
  const cipher = makeCipher();
  const service = secretOAuth(cipher);
  const plaintext = JSON.stringify({
    org_id: 'org-a',
    id: 'secret-a',
    version: 1,
    nonce: 'nonce-a',
    expires_at: Date.now() + 60000,
  });
  const state = encodeState(cipher, plaintext, 'unknown-key');
  let error: unknown;
  try {
    service.decodeState(state);
  } catch (caught) {
    error = caught;
  }
  expect(statusAndCode(error)).toStrictEqual({
    status: 503,
    code: 'SECRET_KEY_UNAVAILABLE',
  });
});
