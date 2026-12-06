import { expect, test } from 'vitest';
import { accountIdentitySchema } from './identity.schema.ts';

const organization = {
  id: '20000000-0000-4000-8000-000000000001',
  name: 'Malm',
  status: 'active',
};

test('a verified sign-in carries its display identity and organization role', () => {
  expect(
    accountIdentitySchema.parse({
      actor: { kind: 'user', id: 'user_fixture' },
      organization,
      email: 'duc@example.com',
      role: 'org:admin',
    }),
  ).toStrictEqual({
    actor: { kind: 'user', id: 'user_fixture' },
    organization,
    email: 'duc@example.com',
    role: 'org:admin',
  });
});

test('display identity falls back to the username and is optional', () => {
  expect([
    accountIdentitySchema.parse({
      actor: { kind: 'user', id: 'user_fixture' },
      organization,
      username: 'duc',
      role: 'org:member',
    }),
    accountIdentitySchema.parse({ actor: { kind: 'user', id: 'user_fixture' }, organization }),
  ]).toStrictEqual([
    {
      actor: { kind: 'user', id: 'user_fixture' },
      organization,
      username: 'duc',
      role: 'org:member',
    },
    { actor: { kind: 'user', id: 'user_fixture' }, organization },
  ]);
});

test('the sign-in branch tolerates fields added after this client was released', () => {
  expect(
    accountIdentitySchema.parse({
      actor: { kind: 'user', id: 'user_fixture' },
      organization,
      email: 'duc@example.com',
      future_field: true,
    }),
  ).toStrictEqual({
    actor: { kind: 'user', id: 'user_fixture' },
    organization,
    email: 'duc@example.com',
  });
});

test('an organization API key is not described as a person', () => {
  expect(
    accountIdentitySchema.parse({ actor: { kind: 'api-key', id: 'key_fixture' }, organization }),
  ).toStrictEqual({
    actor: { kind: 'api-key', id: 'key_fixture' },
    organization,
  });
  expect(
    accountIdentitySchema.parse({
      actor: { kind: 'api-key', id: 'key_fixture' },
      organization,
    }).actor.kind,
  ).toBe('api-key');
});
