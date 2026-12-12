import { expect, test, vi } from 'vitest';
import { cliErrors } from '../errors.ts';

const store = vi.hoisted(() => ({ set: vi.fn(), remove: vi.fn(), names: new Array<string>() }));
vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    constructor(_service: string, name: string) {
      store.names.push(name);
    }
    setPassword = store.set;
    deletePassword = store.remove;
  },
}));

const { assertCredentialStoreUsable } = await import('./credentials.ts');

test('the probe writes and removes one throwaway entry', async () => {
  store.set.mockResolvedValue(undefined);
  store.remove.mockResolvedValue(true);
  await assertCredentialStoreUsable();
  expect(store.set).toHaveBeenCalledOnce();
  expect(store.remove).toHaveBeenCalledOnce();
  expect(store.names[0]).toMatch(/^login-probe-/);
});

test('a store that cannot write fails with the credential-store error', async () => {
  store.set.mockRejectedValue(new Error('no secret service'));
  await expect(assertCredentialStoreUsable()).rejects.toStrictEqual(
    cliErrors.credentialStoreUnavailable('Error'),
  );
});
