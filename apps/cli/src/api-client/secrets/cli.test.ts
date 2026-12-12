import { Readable } from 'node:stream';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { randomUUID as uuid } from 'node:crypto';
import { secretMetadataSchema } from '@malm/contracts';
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
const secret = (name: string, revision: number) =>
  secretMetadataSchema.parse({
    id: uuid(),
    org_id: org,
    name,
    use: 'trial',
    auth: { type: 'static' },
    destinations: ['https://api.example.com'],
    revision,
    status: 'active',
    check_status: 'not_checked',
    checked_at: null,
  });
const modelSecret = { ...secret('model-key', 1), use: 'model', destinations: [] };
const sandboxSecret = { ...secret('e2b-key', 1), use: 'sandbox', destinations: [] };
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'malm-secrets-cli-'));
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
  createCli(directory).parseAsync(['--json', 'secrets', ...args], { from: 'user' });

test('the secrets group covers the merged lifecycle', () => {
  const program = createCli('/');
  const secrets = program.commands.find((command) => command.name() === 'secrets');
  expect.assert(secrets);
  expect(secrets.commands.map((command) => command.name()).sort()).toStrictEqual([
    'add',
    'authorize',
    'delete',
    'list',
    'replace',
  ]);
  const add = secrets.commands.find((command) => command.name() === 'add');
  expect.assert(add);
  expect(add.options.find((option) => option.long === '--from-env')?.mandatory).toBe(false);
  expect(add.options.some((option) => option.long === '--value')).toBe(false);
});

test('add --from-env sends the one value without putting it in arguments', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  try {
    const created = secret('example-api', 1);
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
    expect(request[2]).toBe(`/v1/orgs/${org}/secrets`);
    expect(request[3]).toBe(secretMetadataSchema);
    const anyId: unknown = expect.any(String);
    expect(request[4]).toStrictEqual({
      method: 'POST',
      statuses: [201],
      json: {
        id: anyId,
        name: 'example-api',
        use: 'trial',
        auth: { type: 'static' },
        destinations: ['https://api.example.com'],
        value: 'synthetic-value',
      },
    });
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
});

test('add --secret-stdin sends the piped value without its trailing newline', async () => {
  const created = secret('example-api', 1);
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
  const anyId: unknown = expect.any(String);
  expect(boundary.request.mock.calls[1]?.[4]).toStrictEqual({
    method: 'POST',
    statuses: [201],
    json: {
      id: anyId,
      name: 'example-api',
      use: 'trial',
      auth: { type: 'static' },
      destinations: ['https://api.example.com'],
      value: 'synthetic-value',
    },
  });
});

test('replace and delete address the secret by id with expected_revision', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  try {
    const current = secret('example-api', 2);
    boundary.request.mockResolvedValueOnce({ items: [current], next_cursor: null });
    boundary.request.mockResolvedValueOnce({ ...current, revision: 3 });
    await run('replace', 'example-api', '--from-env', 'MALM_TEST_VALUE');
    const replace = boundary.request.mock.calls[1];
    expect.assert(replace);
    expect(replace[2]).toBe(`/v1/orgs/${org}/secrets/${current.id}`);
    expect(replace[4]).toStrictEqual({
      method: 'PUT',
      statuses: [200],
      json: { expected_revision: 2, value: 'synthetic-value' },
    });

    boundary.request.mockReset();
    boundary.request.mockResolvedValueOnce({ items: [current], next_cursor: null });
    boundary.request.mockResolvedValueOnce({ ...current, status: 'disabled' });
    await run('delete', 'example-api');
    const removed = boundary.request.mock.calls[1];
    expect.assert(removed);
    expect(removed[2]).toBe(`/v1/orgs/${org}/secrets/${current.id}`);
    expect(removed[4]).toStrictEqual({
      method: 'DELETE',
      statuses: [200],
      json: { expected_revision: 2 },
    });
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
});

test('add without --use is a missing required input before any request', async () => {
  const program = createCli(directory);
  const missing = await program
    .parseAsync(
      ['--json', 'secrets', 'add', 'example-api', '--destination', 'https://api.example.com'],
      {
        from: 'user',
      },
    )
    .catch((error: unknown) => error);
  expect.assert(missing instanceof CommanderError);
  expect(commandInputError(program, missing)).toMatchObject({
    code: 'INVALID_ARGUMENTS',
    message: 'Missing required input: --use <use>.',
    hint: 'Run malm secrets add --help.',
  });
  expect(boundary.request).not.toHaveBeenCalled();
});

test('add with an unknown --use fails before any request', async () => {
  await expect(
    run('add', 'example-api', '--use', 'gateway', '--destination', 'https://api.example.com'),
  ).rejects.toMatchObject({ code: 'SECRET_INPUT_INVALID' });
  expect(boundary.request).not.toHaveBeenCalled();
});

test('add --use model sends the use in the create request', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  try {
    boundary.request.mockResolvedValueOnce({ items: [], next_cursor: null });
    boundary.request.mockResolvedValueOnce(modelSecret);
    await run('add', 'model-key', '--use', 'model', '--from-env', 'MALM_TEST_VALUE');
    const request = boundary.request.mock.calls[1]?.[4];
    expect.assert(request);
    // The receipt picks a fresh id for each add.
    const anyId: unknown = expect.any(String);
    expect(request.json).toStrictEqual({
      id: anyId,
      name: 'model-key',
      use: 'model',
      auth: { type: 'static' },
      destinations: [],
      value: 'synthetic-value',
    });
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
});

test.each(['model', 'sandbox'])(
  'add --use %s with --destination fails with SECRET_DESTINATION_INVALID before any request',
  async (use) => {
    await expect(
      run('add', 'provider-key', '--use', use, '--destination', 'https://api.example.com'),
    ).rejects.toMatchObject({
      code: 'SECRET_DESTINATION_INVALID',
      hint: 'Run the command again without --destination.',
    });
    expect(boundary.request).not.toHaveBeenCalled();
  },
);

test('add --use trial without --destination fails with SECRET_DESTINATION_INVALID before any request', async () => {
  await expect(run('add', 'example-api', '--use', 'trial')).rejects.toMatchObject({
    code: 'SECRET_DESTINATION_INVALID',
  });
  expect(boundary.request).not.toHaveBeenCalled();
});

test('add refuses an existing name with another use before reading the value', async () => {
  boundary.request.mockResolvedValueOnce({
    items: [{ ...secret('example-api', 1), use: 'model' }],
    next_cursor: null,
  });
  await expect(
    run('add', 'example-api', '--use', 'trial', '--destination', 'https://api.example.com'),
  ).rejects.toMatchObject({ code: 'SECRET_SCOPE_MISMATCH' });
  expect(boundary.request).toHaveBeenCalledTimes(1);
});

test('a saved trial secret names its eval.json reference', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    boundary.request.mockResolvedValueOnce({ items: [], next_cursor: null });
    boundary.request.mockResolvedValueOnce(secret('example-api', 1));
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
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
  const printed = write.mock.calls.map(([text]) => String(text)).join('');
  expect(JSON.parse(printed)).toMatchObject({
    next: 'Reference it in eval.json as { "secret": "example-api" }, then rerun eval setup.',
  });
});

test('a saved sandbox secret points at choosing a sandbox', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    boundary.request.mockResolvedValueOnce({ items: [], next_cursor: null });
    boundary.request.mockResolvedValueOnce(sandboxSecret);
    await run('add', 'e2b-key', '--use', 'sandbox', '--from-env', 'MALM_TEST_VALUE');
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
  const printed = write.mock.calls.map(([text]) => String(text)).join('');
  expect(JSON.parse(printed)).toMatchObject({
    next: 'Run malm sandboxes use <provider> --secret e2b-key to run trials on a provider.',
  });
});

test('a saved model secret does not point at eval setup', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    boundary.request.mockResolvedValueOnce({ items: [], next_cursor: null });
    boundary.request.mockResolvedValueOnce(modelSecret);
    await run('add', 'model-key', '--use', 'model', '--from-env', 'MALM_TEST_VALUE');
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
  const printed = write.mock.calls.map(([text]) => String(text)).join('');
  expect(JSON.parse(printed)).toMatchObject({
    next: 'eval.json cannot reference this secret. Run malm secrets list to check it.',
  });
});

test('list shows each secret use', async () => {
  const listed = { items: [modelSecret, secret('example-api', 1)], next_cursor: null };
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const printed = () => write.mock.calls.map(([text]) => String(text)).join('');
  boundary.request.mockResolvedValueOnce(listed);
  // Human output needs both terminals interactive.
  for (const stream of [process.stdin, process.stdout]) {
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  }
  try {
    await createCli(directory).parseAsync(['secrets', 'list'], { from: 'user' });
  } finally {
    for (const stream of [process.stdin, process.stdout]) {
      Object.defineProperty(stream, 'isTTY', { value: undefined, configurable: true });
    }
  }
  expect(printed()).toContain('model-key');
  expect(printed()).toContain('model · active · not_checked · r1\n');
  expect(printed()).toContain('trial · active · not_checked · r1 · https://api.example.com');

  write.mockClear();
  boundary.request.mockResolvedValueOnce(listed);
  await run('list');
  expect(JSON.parse(printed())).toMatchObject({
    data: {
      items: [
        { name: 'model-key', use: 'model', destinations: [] },
        { name: 'example-api', use: 'trial', destinations: ['https://api.example.com'] },
      ],
    },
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
    code: 'SECRET_INPUT_REQUIRED',
  });
  expect(boundary.request).toHaveBeenCalledTimes(1);
});

test('a value over 16 KiB is invalid input and nothing is sent', async () => {
  process.env['MALM_TEST_VALUE'] = 'x'.repeat(16 * 1024 + 1);
  try {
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
        'MALM_TEST_VALUE',
      ),
    ).rejects.toMatchObject({ code: 'SECRET_INPUT_INVALID' });
    expect(boundary.request).toHaveBeenCalledTimes(1);
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
});

test('an OAuth secret without a client secret refuses a supplied value', async () => {
  process.env['MALM_TEST_VALUE'] = 'synthetic-value';
  const oauthConfig = join(directory, 'oauth.json');
  await writeFile(
    oauthConfig,
    JSON.stringify({
      type: 'oauth2',
      flow: 'authorization_code',
      resource: 'https://api.example.com/mcp',
    }),
  );
  try {
    boundary.request.mockResolvedValueOnce({ items: [], next_cursor: null });
    await expect(
      run(
        'add',
        'oauth-api',
        '--use',
        'trial',
        '--destination',
        'https://api.example.com',
        '--oauth-config',
        oauthConfig,
        '--from-env',
        'MALM_TEST_VALUE',
      ),
    ).rejects.toMatchObject({
      code: 'SECRET_INPUT_INVALID',
      hint: 'Run the command again without --from-env or --secret-stdin.',
    });
    expect(boundary.request).toHaveBeenCalledTimes(1);
  } finally {
    delete process.env['MALM_TEST_VALUE'];
  }
});

test.each(['pending', 'authorized'] as const)(
  'authorize --poll with status %s sets next_action',
  async (status) => {
    const oauth = {
      ...secret('oauth-api', 1),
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
