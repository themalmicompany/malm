import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as Client from './client.ts';
import type * as Presentation from '../presentation.ts';
import { createCli } from '../cli.ts';

const boundary = vi.hoisted(() => ({
  identity: vi.fn<typeof Client.readIdentity>(),
  request: vi.fn(),
  print: vi.fn<typeof Presentation.printResult>(),
}));
vi.mock('./client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  readIdentity: boundary.identity,
  requestApiJson: boundary.request,
}));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: vi.fn(),
}));
vi.mock('../presentation.ts', async (original) => ({
  ...(await original<typeof Presentation>()),
  printResult: boundary.print,
  outputMode: (jsonRequested: boolean) => (jsonRequested ? 'json' : 'human'),
}));

const organization = {
  id: '20000000-0000-4000-8000-000000000001',
  name: 'Malm',
  status: 'active' as const,
};
const identity = {
  actor: { kind: 'user' as const, id: 'user_fixture' },
  organization,
  email: 'duc@example.com',
  role: 'org:admin' as const,
};
const createdKey = {
  id: 'key_fixture',
  name: 'continuous integration',
  start: 'malm_a',
  key: 'malm_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  created_at: '2026-12-02T00:00:00.000Z',
  expires_at: '2027-03-02T00:00:00.000Z',
};
const listedKeys = {
  items: [
    {
      id: 'key_fixture',
      name: 'continuous integration',
      start: 'malm_a',
      created_at: '2026-12-02T00:00:00.000Z',
      expires_at: '2027-03-02T00:00:00.000Z',
      last_used_at: null,
    },
  ],
  next_cursor: null,
};

const run = async (argv: string[]) => {
  await createCli('/unused-package-root').parseAsync(argv, { from: 'user' });
};
/** The first recorded call, failing the test when the mock was not called. */
const firstCall = (mock: {
  mock: { calls: readonly (readonly unknown[])[] };
}): readonly unknown[] => {
  const call = mock.mock.calls[0];
  if (call === undefined) {
    throw new Error('Expected the mock to have been called.');
  }
  return call;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('MALM_API_KEY', 'fixture-only-key');
  vi.stubEnv('MALM_API_ORIGIN', 'https://api.malmhq.com');
  boundary.identity.mockResolvedValue(identity);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('api-keys create sends the name and prints the key once with a warning', async () => {
  boundary.request.mockResolvedValue(createdKey);
  await run(['api-keys', 'create', 'continuous integration']);
  expect(boundary.request).toHaveBeenCalledTimes(1);
  const [origin, key, path, , options] = firstCall(boundary.request);
  expect([origin, key, path]).toStrictEqual([
    'https://api.malmhq.com',
    'fixture-only-key',
    `/v1/orgs/${organization.id}/api-keys`,
  ]);
  expect(options).toMatchObject({
    method: 'POST',
    statuses: [201],
    json: { name: 'continuous integration' },
  });
  expect(boundary.print).toHaveBeenCalledTimes(1);
  const [, mode, human] = firstCall(boundary.print);
  expect(mode).toBe('human');
  expect(human).toStrictEqual({
    title: 'Organization API key created',
    fields: [
      ['Name', 'continuous integration'],
      ['Start', 'malm_a'],
      ['Key', createdKey.key],
      ['Expires', '2027-03-02T00:00:00.000Z'],
    ],
    next: 'Store this key now; it is shown only once and will not be shown again.',
  });
});

test('api-keys create --json returns the key in the data payload', async () => {
  boundary.request.mockResolvedValue(createdKey);
  await run(['--json', 'api-keys', 'create', 'continuous integration']);
  expect(firstCall(boundary.print)[0]).toStrictEqual(createdKey);
  expect(firstCall(boundary.print)[1]).toBe('json');
});

test('api-keys list shows keys without their secrets', async () => {
  boundary.request.mockResolvedValue(listedKeys);
  await run(['api-keys', 'list']);
  expect(boundary.request).toHaveBeenCalledTimes(1);
  const [origin, key, path] = firstCall(boundary.request);
  expect([origin, key, path]).toStrictEqual([
    'https://api.malmhq.com',
    'fixture-only-key',
    `/v1/orgs/${organization.id}/api-keys`,
  ]);
  const [, mode, human] = firstCall(boundary.print);
  expect(mode).toBe('human');
  expect(human).toStrictEqual({
    title: 'Organization API keys',
    fields: [
      ['continuous integration · malm_a', 'Expires 2027-03-02T00:00:00.000Z · last used never'],
    ],
    next: 'Run malm api-keys create <name> to add a key, or malm api-keys delete <api_key_id> to revoke one.',
  });
});

test('api-keys list --json returns the items payload', async () => {
  boundary.request.mockResolvedValue(listedKeys);
  await run(['--json', 'api-keys', 'list']);
  expect(firstCall(boundary.print)[0]).toStrictEqual(listedKeys);
});

test('api-keys delete sends DELETE and reports the deleted id', async () => {
  boundary.request.mockResolvedValue(undefined);
  await run(['api-keys', 'delete', 'key_fixture']);
  expect(boundary.request).toHaveBeenCalledTimes(1);
  const [origin, key, path, , options] = firstCall(boundary.request);
  expect([origin, key, path]).toStrictEqual([
    'https://api.malmhq.com',
    'fixture-only-key',
    `/v1/orgs/${organization.id}/api-keys/key_fixture`,
  ]);
  expect(options).toMatchObject({ method: 'DELETE', statuses: [204] });
  const [data, mode, human] = firstCall(boundary.print);
  expect([data, mode]).toStrictEqual([{ id: 'key_fixture', deleted: true }, 'human']);
  expect(human).toStrictEqual({
    title: 'Organization API key deleted',
    fields: [['Key', 'key_fixture']],
    next: 'Run malm api-keys list to check the remaining keys.',
  });
});

test('api-keys delete --json reports the deleted id', async () => {
  boundary.request.mockResolvedValue(undefined);
  await run(['--json', 'api-keys', 'delete', 'key_fixture']);
  expect(firstCall(boundary.print)[0]).toStrictEqual({ id: 'key_fixture', deleted: true });
  expect(firstCall(boundary.print)[1]).toBe('json');
});

test('api-keys delete URL-encodes an id that contains a slash', async () => {
  boundary.request.mockResolvedValue(undefined);
  await run(['api-keys', 'delete', 'key/with/slash']);
  expect(boundary.request).toHaveBeenCalledTimes(1);
  const [origin, key, path, , options] = firstCall(boundary.request);
  expect([origin, key, path]).toStrictEqual([
    'https://api.malmhq.com',
    'fixture-only-key',
    `/v1/orgs/${organization.id}/api-keys/key%2Fwith%2Fslash`,
  ]);
  expect(options).toMatchObject({ method: 'DELETE', statuses: [204] });
});
