import { expect, test } from 'vitest';
import { browserOrganizationIdSchema } from './browser-report.schema.ts';

const accepts = (value: string) => browserOrganizationIdSchema.safeParse(value).success;

test('a built-in organization id is exactly 32 alphanumerics', () => {
  expect({ builtIn: accepts('a'.repeat(32)), retained: accepts('org_fixture') }).toStrictEqual({
    builtIn: true,
    retained: true,
  });
});

test('ids just outside the built-in organization id pattern are rejected', () => {
  expect({
    tooShort: accepts('a'.repeat(31)),
    tooLong: accepts('a'.repeat(33)),
    nonAlphanumeric: accepts(`${'a'.repeat(31)}-`),
  }).toStrictEqual({ tooShort: false, tooLong: false, nonAlphanumeric: false });
});
