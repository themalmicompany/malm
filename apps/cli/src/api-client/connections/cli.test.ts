import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { randomUUID as uuid } from 'node:crypto';
import { connectionMetadataSchema } from '@malm/contracts';
import { CommanderError } from 'commander';
import { commandInputError, createCli } from '../../cli.ts';
import type * as accountModule from '../account.ts';
import type * as apiClientModule from '../client.ts';

const boundary = vi.hoisted(() => ({
  account: vi.fn<typeof accountModule.loadAccount>(),
  request:
    vi.fn<(...args: Parameters<typeof apiClientModule.requestApiJson>) => Promise<unknown>>(),
}));
vi.mock('../account.ts', async (original) => ({
  ...(await original<typeof accountModule>()),
  loadAccount: boundary.account,
}));
vi.mock('../client.ts', async (original) => ({
  ...(await original<typeof apiClientModule>()),
  requestApiJson: boundary.request,
}));

Object.defineProperty(globalThis, 'MALM_CLI_VERSION', {
  value: '0.0.0-test',
  configurable: true,
});

const origin = 'https://fixture.invalid';
const org = uuid();
const account = {
  origin,
  profile: 'local',
  key: 'fixture-key',
  identity: {
    actor: { kind: 'api-key' as const, id: 'fixture-key-id' },
    organization: {
      id: org,
      name: 'Fixture',
      status: 'active' as const,
    },
  },
};
const connection = (name: string, revision: number) =>
  connectionMetadataSchema.parse({
    id: uuid(),
    org_id: org,
    name,
    use: 'trial',
    auth: { type: 'static', fields: ['value'] },
    destinations: ['https://api.example.com'],
    fields: ['value'],
    revision,
    status: 'active',
    check_status: 'not_checked',
    checked_at: null,
  });
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'malm-connections-cli-'));
  vi.spyOn(process, 'cwd').mockReturnValue(directory);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  boundary.account.mockResolvedValue(account);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  await rm(directory, { recursive: true, force: true });
});

const run = (...args: string[]) =>
  createCli(directory).parseAsync(['--json', 'connections', ...args], { from: 'user' });

test('the connections group covers the merged lifecycle', () => {
  const program = createCli('/');
  const connections = program.commands.find((command) => command.name() === 'connections');
  expect.assert(connections);
  expect(connections.commands.map((command) => command.name()).sort()).toStrictEqual([
    'add',
    'authorize',
    'delete',
    'list',
    'replace',
  ]);
  const add = connections.commands.find((command) => command.name() === 'add');
  expect.assert(add);
  expect(add.options.find((option) => option.long === '--from-env')?.mandatory).toBe(false);
  expect(add.options.some((option) => option.long === '--value')).toBe(false);
});

test('add --from-env creates one value field without putting the value in arguments', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  try {
    const created = connection('example-api', 1);
    boundary.request.mockResolvedValueOnce({ items: [], next_cursor: null });
    boundary.request.mockResolvedValueOnce(created);
    await run(
      'add',
      'example-api',
      '--use',
      'trial',
      '--destination',
      'https://api.example.com',
      '--from-env',
      'MALM_TEST_VALUE',
    );
    const request = boundary.request.mock.calls[1];
    expect.assert(request);
    expect(request[2]).toBe(`/v1/orgs/${org}/connections`);
    expect(request[3]).toBe(connectionMetadataSchema);
    expect(request[4]).toMatchObject({
      method: 'POST',
      statuses: [201],
      json: {
        name: 'example-api',
        use: 'trial',
        auth: { type: 'static', fields: ['value'] },
        destinations: ['https://api.example.com'],
        credentials: { value: 'synthetic-value' },
      },
    });
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
});

test('add --secret-stdin without --field stores the single value field', async () => {
  const created = connection('example-api', 1);
  boundary.request.mockResolvedValueOnce({ items: [], next_cursor: null });
  boundary.request.mockResolvedValueOnce(created);
  const original = Object.getOwnPropertyDescriptor(process, 'stdin');
  Object.defineProperty(process, 'stdin', {
    configurable: true,
    value: Readable.from([Buffer.from('synthetic-value\n')]),
  });
  try {
    await run(
      'add',
      'example-api',
      '--use',
      'trial',
      '--destination',
      'https://api.example.com',
      '--secret-stdin',
    );
  } finally {
    if (original) {
      Object.defineProperty(process, 'stdin', original);
    }
  }
  expect(boundary.request.mock.calls[1]?.[4]).toMatchObject({
    method: 'POST',
    json: {
      auth: { type: 'static', fields: ['value'] },
      credentials: { value: 'synthetic-value' },
    },
  });
});

test('replace and delete address the connection by id with expected_revision', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  try {
    const current = connection('example-api', 2);
    boundary.request.mockResolvedValueOnce({ items: [current], next_cursor: null });
    boundary.request.mockResolvedValueOnce({ ...current, revision: 3 });
    await run('replace', 'example-api', '--from-env', 'MALM_TEST_VALUE');
    const replace = boundary.request.mock.calls[1];
    expect.assert(replace);
    expect(replace[2]).toBe(`/v1/orgs/${org}/connections/${current.id}`);
    expect(replace[4]).toMatchObject({
      method: 'PUT',
      json: { expected_revision: 2, credentials: { value: 'synthetic-value' } },
    });

    boundary.request.mockReset();
    boundary.request.mockResolvedValueOnce({ items: [current], next_cursor: null });
    boundary.request.mockResolvedValueOnce({ ...current, status: 'disabled' });
    await run('delete', 'example-api');
    const removed = boundary.request.mock.calls[1];
    expect.assert(removed);
    expect(removed[2]).toBe(`/v1/orgs/${org}/connections/${current.id}`);
    expect(removed[4]).toMatchObject({ method: 'DELETE', json: { expected_revision: 2 } });
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
});

test('add without --use is a missing required input before any request', async () => {
  const program = createCli(directory);
  const missing = await program
    .parseAsync(
      ['--json', 'connections', 'add', 'example-api', '--destination', 'https://api.example.com'],
      {
        from: 'user',
      },
    )
    .catch((error: unknown) => error);
  expect.assert(missing instanceof CommanderError);
  expect(commandInputError(program, missing)).toMatchObject({
    code: 'INVALID_ARGUMENTS',
    message: 'Missing required input: --use <use>.',
    hint: 'Run malm connections add --help.',
  });
  expect(boundary.request).not.toHaveBeenCalled();
});

test('add with an unknown --use fails before any request', async () => {
  await expect(
    run('add', 'example-api', '--use', 'gateway', '--destination', 'https://api.example.com'),
  ).rejects.toMatchObject({ code: 'CONNECTION_INPUT_INVALID' });
  expect(boundary.request).not.toHaveBeenCalled();
});

test('add --use model sends the use in the create request', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  try {
    boundary.request.mockResolvedValueOnce({ items: [], next_cursor: null });
    boundary.request.mockResolvedValueOnce({ ...connection('model-key', 1), use: 'model' });
    await run(
      'add',
      'model-key',
      '--use',
      'model',
      '--destination',
      'https://api.example.com',
      '--from-env',
      'MALM_TEST_VALUE',
    );
    const request = boundary.request.mock.calls[1]?.[4];
    expect.assert(request);
    // The receipt picks a fresh id for each add.
    const anyId: unknown = expect.any(String);
    expect(request.json).toStrictEqual({
      id: anyId,
      name: 'model-key',
      use: 'model',
      auth: { type: 'static', fields: ['value'] },
      destinations: ['https://api.example.com'],
      credentials: { value: 'synthetic-value' },
    });
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
});

test('add refuses an existing name with another use before reading the value', async () => {
  boundary.request.mockResolvedValueOnce({
    items: [{ ...connection('example-api', 1), use: 'model' }],
    next_cursor: null,
  });
  await expect(
    run('add', 'example-api', '--use', 'trial', '--destination', 'https://api.example.com'),
  ).rejects.toMatchObject({ code: 'CONNECTION_SCOPE_MISMATCH' });
  expect(boundary.request).toHaveBeenCalledTimes(1);
});

test('a saved model connection does not point at eval setup', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    boundary.request.mockResolvedValueOnce({ items: [], next_cursor: null });
    boundary.request.mockResolvedValueOnce({ ...connection('model-key', 1), use: 'model' });
    await run(
      'add',
      'model-key',
      '--use',
      'model',
      '--destination',
      'https://api.example.com',
      '--from-env',
      'MALM_TEST_VALUE',
    );
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
  const printed = write.mock.calls.map(([text]) => String(text)).join('');
  expect(JSON.parse(printed)).toMatchObject({
    next: 'eval.json cannot reference this connection. Run malm connections list to check it.',
  });
});

test('list shows each connection use', async () => {
  const listed = { items: [{ ...connection('model-key', 1), use: 'model' }], next_cursor: null };
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const printed = () => write.mock.calls.map(([text]) => String(text)).join('');
  boundary.request.mockResolvedValueOnce(listed);
  // Human output needs both terminals interactive.
  for (const stream of [process.stdin, process.stdout]) {
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  }
  try {
    await createCli(directory).parseAsync(['connections', 'list'], { from: 'user' });
  } finally {
    for (const stream of [process.stdin, process.stdout]) {
      Object.defineProperty(stream, 'isTTY', { value: undefined, configurable: true });
    }
  }
  expect(printed()).toContain('model-key');
  expect(printed()).toContain('model · active · not_checked · r1 · value');

  write.mockClear();
  boundary.request.mockResolvedValueOnce(listed);
  await run('list');
  expect(JSON.parse(printed())).toMatchObject({
    data: { items: [{ name: 'model-key', use: 'model' }] },
  });
});

test('a missing value environment variable fails before any write', async () => {
  boundary.request.mockResolvedValueOnce({ items: [], next_cursor: null });
  await expect(
    run(
      'add',
      'example-api',
      '--use',
      'trial',
      '--destination',
      'https://api.example.com',
      '--from-env',
      'MALM_MISSING_VALUE',
    ),
  ).rejects.toMatchObject({
    code: 'CONNECTION_INPUT_REQUIRED',
  });
  expect(boundary.request).toHaveBeenCalledTimes(1);
});

test.each(['pending', 'authorized'] as const)(
  'authorize --poll with status %s sets next_action',
  async (status) => {
    const oauth = {
      ...connection('oauth-api', 1),
      auth: {
        type: 'oauth2' as const,
        flow: 'authorization_code' as const,
        resource: 'https://api.example.com/mcp',
      },
    };
    boundary.request.mockResolvedValueOnce({ items: [oauth], next_cursor: null });
    boundary.request.mockResolvedValueOnce({ status });
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    await run('authorize', 'oauth-api', '--poll');
    // Once authorized there is nothing left to poll.
    expect(written.join('')).toMatch(
      status === 'authorized' ? /"next_action":\s*null/u : /"next_action":\s*\{/u,
    );
  },
);
