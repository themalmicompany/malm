import { expect, test } from 'vitest';
import { actorPrincipalSchema, newId, uuidSchema } from '@malm/contracts';
import { authAdvanced } from './auth-config.ts';

test('new ids are UUID v7 and never repeat', () => {
  const ids = [newId(), newId(), newId()];
  for (const id of ids) {
    expect(uuidSchema.safeParse(id).success).toBe(true);
    expect(id[14]).toBe('7');
  }
  expect(new Set(ids).size).toBe(ids.length);
});

test('the id schema accepts v7 and refuses any other UUID version', () => {
  expect(uuidSchema.parse('01a23da3-c0ff-7633-899a-1509555f15d2')).toBe(
    '01a23da3-c0ff-7633-899a-1509555f15d2',
  );
  for (const value of [
    '20000000-0000-4000-8000-000000000001',
    '01a23da3-c0ff-7633-899a-1509555f15d',
    'org_fixture',
  ]) {
    expect(uuidSchema.safeParse(value).success).toBe(false);
  }
});

test('Better Auth generates UUID v7 ids', () => {
  expect(uuidSchema.safeParse(authAdvanced.database.generateId()).success).toBe(true);
});

test('a principal is an actor and its organization id', () => {
  for (const kind of ['api-key', 'user'] as const) {
    expect(
      actorPrincipalSchema.parse({ actor: { kind, id: 'actor-id' }, org_id: 'org-id' }),
    ).toStrictEqual({ actor: { kind, id: 'actor-id' }, org_id: 'org-id' });
  }
  for (const value of [
    { key_id: 'key-id', org_id: 'org-id' },
    { actor: { kind: 'service', id: 'actor-id' }, org_id: 'org-id' },
    { actor: { kind: 'user', id: 'actor-id' }, org_id: '' },
    { actor: { kind: 'user', id: 'actor-id' }, org_id: 'org-id', extra: true },
  ]) {
    expect(actorPrincipalSchema.safeParse(value).success).toBe(false);
  }
});
