import { publicOAuthRequest } from './oauth.ts';
import { expect, test } from 'vitest';
import { mkdtemp, writeFile, chmod, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { secretCipher, loadSecretCipher, readCredentialsPayload } from './encryption.ts';

// 20 characters: Node's JSON.parse error message echoes offending input up to
// 20 characters, so this marker survives into a rethrown SyntaxError in full.
const MARKER = 'PLAINTEXT-MARKER-7f3';
const makeCipher = () => secretCipher({ active: 'a', keys: { a: '11'.repeat(32) } });
const rowFor = (c: ReturnType<typeof secretCipher>, plaintext: string) => ({
  org_id: 'org-a',
  id: 'secret-a',
  revision: 1,
  ...c.encrypt(plaintext, { org_id: 'org-a', id: 'secret-a', revision: 1 }),
});
/** Every way an error can be serialized, plus its cause; the marker must appear in none. */
const errorTexts = (error: unknown): { texts: string[]; cause: unknown } => {
  if (!(error instanceof Error)) {
    throw new Error('expected an Error');
  }
  return {
    texts: [
      String(error),
      error.message,
      error.stack ?? '',
      JSON.stringify(error),
      inspect(error, { depth: 10 }),
    ],
    cause: error.cause,
  };
};

test('authenticated storage binds the org, secret and revision, and supports key rotation', () => {
  const cipher = secretCipher({ active: 'a', keys: { a: '11'.repeat(32) } });
  const value = {
    org_id: 'org-a',
    id: 'secret-a',
    revision: 1,
    ...cipher.encrypt('synthetic-token', { org_id: 'org-a', id: 'secret-a', revision: 1 }),
  };
  expect(cipher.decrypt(value)).toBe('synthetic-token');
  expect(value.encrypted_token).not.toContain('synthetic-token');
  expect(
    cipher.encrypt('synthetic-token', { org_id: 'org-a', id: 'secret-a', revision: 1 }),
  ).not.toStrictEqual({
    key_id: value.key_id,
    encrypted_token: value.encrypted_token,
  });
  for (const changed of [
    { org_id: 'org-b' },
    { id: 'secret-b' },
    { revision: 2 },
    { encrypted_token: Buffer.alloc(48).toString('base64') },
  ]) {
    expect(() => cipher.decrypt({ ...value, ...changed })).toThrow(
      'Secret encryption is unavailable.',
    );
  }
  const next = secretCipher({ active: 'b', keys: { a: '11'.repeat(32), b: '22'.repeat(32) } });
  expect(next.decrypt(value)).toBe('synthetic-token');
  expect(
    next.encrypt('synthetic-token', { org_id: 'org-a', id: 'secret-a', revision: 2 }).key_id,
  ).toBe('b');
  expect(() =>
    secretCipher({ active: 'b', keys: { b: '22'.repeat(32) } }).decrypt(value),
  ).toThrow();
});

test.skipIf(process.platform === 'win32')(
  'key loading requires an existing protected regular file and never generates a replacement',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'malm-secret-key-'));
    const path = join(directory, 'keys.json');
    try {
      expect(await loadSecretCipher()).toBeUndefined();
      await expect(loadSecretCipher(path)).rejects.toMatchObject({
        code: 'SECRET_KEY_UNAVAILABLE',
      });
      await writeFile(path, JSON.stringify({ active: 'test', keys: { test: '12'.repeat(32) } }), {
        mode: 0o600,
      });
      expect(await loadSecretCipher(path)).toBeDefined();
      await chmod(path, 0o644);
      await expect(loadSecretCipher(path)).rejects.toMatchObject({
        code: 'SECRET_KEY_UNAVAILABLE',
      });
      await chmod(path, 0o600);
      await symlink(path, join(directory, 'link'));
      await expect(loadSecretCipher(join(directory, 'link'))).rejects.toMatchObject({
        code: 'SECRET_KEY_UNAVAILABLE',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('a non-JSON decrypted payload never echoes its plaintext', () => {
  const c = makeCipher();
  const row = rowFor(c, MARKER);
  let error: unknown;
  try {
    readCredentialsPayload(c, row);
  } catch (caught) {
    error = caught;
  }
  const { texts, cause } = errorTexts(error);
  for (const text of texts) {
    expect(text).not.toContain(MARKER);
  }
  expect(cause).toBeUndefined();
});

test('a payload that fails the schema never echoes its values', () => {
  // The marker appears both as a credential value and as an unrecognized key.
  // Zod v4 does not echo values in its issue messages, but it does echo an
  // unrecognized key (via the `unrecognized_keys` path), so the extra key makes
  // the strict schema reject the payload AND leak the marker if the raw Zod
  // error were ever rethrown instead of the fixed message.
  const plaintext = JSON.stringify({
    values: { token: MARKER },
    history: [],
    [MARKER]: MARKER,
  });
  const c = makeCipher();
  const row = rowFor(c, plaintext);
  let error: unknown;
  try {
    readCredentialsPayload(c, row);
  } catch (caught) {
    error = caught;
  }
  const { texts, cause } = errorTexts(error);
  for (const text of texts) {
    expect(text).not.toContain(MARKER);
  }
  expect(cause).toBeUndefined();
});

test('a key error from decrypt still propagates as SECRET_KEY_UNAVAILABLE', () => {
  const c = makeCipher();
  const row = { ...rowFor(c, '{}'), key_id: 'missing-key' };
  let error: unknown;
  try {
    readCredentialsPayload(c, row);
  } catch (caught) {
    error = caught;
  }
  expect(error).toMatchObject({ status: 503, code: 'SECRET_KEY_UNAVAILABLE' });
});

test('OAuth endpoints cannot reach loopback, private networks or cloud metadata', async () => {
  for (const url of [
    'https://127.0.0.1/token',
    'https://169.254.169.254/token',
    'https://10.0.0.1/token',
    'http://issuer.example/token',
  ]) {
    await expect(
      publicOAuthRequest(url, {
        method: 'POST',
        body: new URLSearchParams({ client_secret: 'synthetic-only' }),
        headers: {},
        redirect: 'manual',
      }),
    ).rejects.toThrow();
  }
});
