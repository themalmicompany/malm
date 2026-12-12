import { expect, test, vi } from 'vitest';
import { cliErrors } from '../errors.ts';

const store = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    setPassword = store.set;
  },
}));

const { assertCredentialStoreUsable } = await import('./credentials.ts');

test('a store that cannot write fails with the credential-store error', async () => {
  store.set.mockRejectedValue(new Error('no secret service'));
  await expect(assertCredentialStoreUsable()).rejects.toStrictEqual(
    cliErrors.credentialStoreUnavailable('Error'),
  );
});
