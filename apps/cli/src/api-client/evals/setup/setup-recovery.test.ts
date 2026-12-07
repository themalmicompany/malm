import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type * as Account from '../../account.ts';
import type * as ApiClient from '../../client.ts';
import type * as Connections from '../../connections/setup.ts';
import {
  evaluationSchema,
  evaluationSetupConfigSchema,
  evaluationUpdateSchema,
  evaluationWriteSchema,
  evalConfigDraftSchema,
  inputPlanRequestSchema,
} from '@malm/eval-contracts';
import { readLocalJson } from '../../files/local.ts';
import { ApiHttpError } from '../../client.ts';
import { canonicalJson, isJsonObject, parseJson, toJsonValue } from '@malm/contracts';
import { CliError } from '../../../errors.ts';
import { setupEvaluation } from './setup.ts';
import { setupOptionsSchema, evalLockSchema } from './setup.schema.ts';
import { applyConnectionPins, evalPendingPath } from './lock.ts';
import { evaluationStarter } from './starter.ts';

const observationFixture = {
  kind: 'linear_mtest_update',
  read_connection: { kind: 'connection', name: 'linear-read', field: 'api_token' },
  allocations: [
    { agent_index: 0, repetition: 1, issue_id: '20000000-0000-4000-8000-000000000002' },
  ],
} as const;

const connections = vi.hoisted(() => ({ attach: vi.fn() }));
vi.mock('../../connections/setup.ts', async (original) => {
  const actual = await original<typeof Connections>();
  return {
    ...actual,
    attachSetupConnections: async (...args: Parameters<typeof actual.attachSetupConnections>) => {
      connections.attach(...args);
      return actual.attachSetupConnections(...args);
    },
  };
});
const api = vi.hoisted(() => ({
  read: vi.fn<(origin: string, key: string, path: string) => Promise<unknown>>(),
  write:
    vi.fn<
      (
        origin: string,
        key: string,
        path: string,
        schema: unknown,
        options?: { json?: unknown; stream?: Readable },
      ) => Promise<unknown>
    >(),
  account: vi.fn(),
}));
vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: api.account,
}));
vi.mock('../../client.ts', async (original) => ({
  ...(await original<typeof ApiClient>()),
  readApiJson: api.read,
  requestApiJson: api.write,
}));
const id = '20000000-0000-4000-8000-000000000001';
let directory: string;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('MALM_API_ORIGIN', 'https://api.malmhq.com');
  directory = await mkdtemp(join(tmpdir(), 'malm-setup-ax-'));
  await writeFile(
    join(directory, 'eval.json'),
    await readFile('tests/support/context7-smoke.json'),
  );
  await writeFile(join(directory, 'fixture.txt'), 'original input');
  await writeFile(join(directory, 'inputs.json'), JSON.stringify({ files: ['fixture.txt'] }));
  api.account.mockResolvedValue({
    origin: 'https://api.malmhq.com',
    profile: 'default',
    key: 'fixture-only-key',
    identity: {
      key_id: 'fixture-key',
      organization: { id, name: 'Fixture', status: 'active' },
    },
  });
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

test('a changed eval.json after an interrupted setup has a way out that discards the receipt', async () => {
  let uploadFails = true;
  let creates = 0;
  let definition: unknown;
  let plan: unknown = null;
  api.read.mockImplementation((_origin, _key, path) =>
    Promise.resolve(path.includes('/uploads') ? plan : definition),
  );
  api.write.mockImplementation((_origin, _key, path, _schema, options) => {
    if (path.endsWith('/evaluations')) {
      creates++;
      const body = evaluationWriteSchema.parse(options?.json);
      definition = {
        id,
        org_id: id,
        name: body.config.name,
        config: { ...body.config, evaluation_id: id },
        revision: 1,
        created_by: { kind: 'api-key', id: 'fixture-key' },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      };
      return Promise.resolve(definition);
    }
    if (path.endsWith('/uploads')) {
      plan = {
        id,
        revision: 1,
        files: inputPlanRequestSchema.parse(options?.json).files,
        state: 'open',
        completed: [],
      };
      return Promise.resolve(plan);
    }
    if (uploadFails) {
      options?.stream?.destroy();
      throw new Error('private transport details must not escape');
    }
    if (path.endsWith('/files/0')) {
      return Promise.resolve({
        uploaded: 0,
        sha256: createHash('sha256').update('original input').digest('hex'),
      });
    }
    return Promise.resolve({
      key: 'sealed/inputs',
      bytes: 14,
      sha256: 'a'.repeat(64),
      revision: 1,
    });
  });
  const config = join(directory, 'eval.json');
  const options = { config, inputManifest: join(directory, 'inputs.json') };
  const account = { profile: 'default', allowLoopbackHttp: false };
  await expect(setupEvaluation(account, options)).rejects.toMatchObject({
    code: 'SETUP_INCOMPLETE',
  });
  const receipt = evalPendingPath(await realpath(directory), 'eval.json');
  const original = await readFile(config, 'utf8');
  await writeFile(config, original.replace('Upstash', 'Upstash Inc.'));
  await expect(setupEvaluation(account, options)).rejects.toMatchObject({
    code: 'SETUP_RESUME_REQUIRED',
  });
  const stuck = await setupEvaluation(account, { ...options, resume: true }).catch(
    (error: unknown) => error,
  );
  expect(stuck).toBeInstanceOf(CliError);
  expect(stuck).toMatchObject({
    code: 'SETUP_SCOPE_INVALID',
  });
  expect(JSON.stringify(stuck instanceof CliError && stuck.details?.['next_action'])).not.toContain(
    '--resume',
  );
  expect(stuck instanceof CliError && stuck.hint).toContain(
    `delete the retained setup receipt at ${receipt}`,
  );
  await unlink(receipt);
  uploadFails = false;
  const result = await setupEvaluation(account, options);
  expect({ status: result.status, creates }).toStrictEqual({ status: 'synchronized', creates: 2 });
});

test('lost upload acknowledgement resumes the original plan and rejects changed bytes', async () => {
  let definition: unknown;
  let plan: {
    id: string;
    revision: number;
    files: { path: string; bytes: number; sha256: string }[];
    state: string;
    completed: number[];
  } | null = null;
  let creates = 0,
    uploads = 0;
  api.read.mockImplementation((_origin, _key, path) =>
    Promise.resolve(path.includes('/uploads') ? plan : definition),
  );
  api.write.mockImplementation((_origin, _key, path, _schema, options) => {
    if (path.endsWith('/evaluations')) {
      creates++;
      const body = evaluationWriteSchema.parse(options?.json);
      definition = {
        id,
        org_id: id,
        name: body.config.name,
        config: { ...body.config, evaluation_id: id },
        revision: 1,
        created_by: { kind: 'api-key', id: 'fixture-key' },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      };
      return Promise.resolve(definition);
    }
    if (path.endsWith('/uploads')) {
      plan = {
        id: id,
        revision: 1,
        files: inputPlanRequestSchema.parse(options?.json).files,
        state: 'open',
        completed: [],
      };
      return Promise.resolve(plan);
    }
    if (path.endsWith('/files/0')) {
      uploads++;
      options?.stream?.destroy();
      expect.assert(plan);
      plan.completed = [0];
      throw new Error('private transport details must not escape');
    }
    return Promise.resolve({
      key: 'sealed/inputs',
      bytes: 100,
      sha256: 'a'.repeat(64),
      revision: 1,
    });
  });
  const options = {
    config: join(directory, 'eval.json'),
    inputManifest: join(directory, 'inputs.json'),
  };
  const account = { profile: 'default', allowLoopbackHttp: false };
  await expect(setupEvaluation(account, options)).rejects.toMatchObject({
    code: 'SETUP_INCOMPLETE',
    details: {
      stage: 'upload_input',
      input_path: 'fixture.txt',
      input_index: 0,
      outcome: 'uncertain',
    },
  });
  await writeFile(join(directory, 'fixture.txt'), 'changed input');
  await expect(setupEvaluation(account, { ...options, resume: true })).rejects.toMatchObject({
    code: 'SETUP_SCOPE_INVALID',
  });
  await writeFile(join(directory, 'fixture.txt'), 'original input');
  const result = await setupEvaluation(account, { ...options, resume: true });
  expect({
    evaluation: result.evaluation_id,
    status: result.status,
    inventory: result.files,
    creates,
    uploads,
  }).toStrictEqual({
    evaluation: id,
    status: 'synchronized',
    inventory: [
      {
        path: 'fixture.txt',
        bytes: 14,
        sha256: (await import('node:crypto'))
          .createHash('sha256')
          .update('original input')
          .digest('hex'),
      },
    ],
    creates: 1,
    uploads: 1,
  });
  const lock = await readLocalJson(result.lock_path, evalLockSchema);
  const entry = lock.entries.find((candidate) => candidate.organization_id === id);
  expect.assert(entry);
  expect(entry.config_sha256).toBe(
    canonicalJson(
      toJsonValue({
        ...evaluationSetupConfigSchema.parse(JSON.parse(await readFile(options.config, 'utf8'))),
        evaluation_id: id,
      }),
    ).hash,
  );
});

test('ambiguous inventories fail before contacting the API', () => {
  expect(
    setupOptionsSchema.safeParse({ input: ['fixture.txt'], inputManifest: 'inputs.json' }).success,
  ).toBe(false);
  expect(api.account).not.toHaveBeenCalled();
});

test('synchronization keeps authoring markers in the local file and out of the definition', async () => {
  const path = join(directory, 'eval.json');
  const original = parseJson(await readFile(path, 'utf8'));
  expect.assert(isJsonObject(original));
  const authored = {
    $schema: 'https://example.invalid/eval/v1.json',
    ...original,
  };
  await writeFile(path, JSON.stringify(authored, null, 2));
  let definition: unknown;
  let createBody: unknown;
  let plan: {
    id: string;
    revision: number;
    files: { path: string; bytes: number; sha256: string }[];
    state: string;
    completed: number[];
  } | null = null;
  api.read.mockImplementation((_origin, _key, requestPath) =>
    Promise.resolve(requestPath.includes('/uploads') ? plan : definition),
  );
  api.write.mockImplementation((_origin, _key, requestPath, _schema, options) => {
    if (requestPath.endsWith('/evaluations')) {
      createBody = options?.json;
      const body = evaluationWriteSchema.parse(options?.json);
      definition = {
        id,
        org_id: id,
        name: body.config.name,
        config: { ...body.config, evaluation_id: id },
        revision: 1,
        created_by: { kind: 'api-key', id: 'fixture-key' },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      };
      return Promise.resolve(definition);
    }
    if (requestPath.endsWith('/uploads')) {
      plan = {
        id: id,
        revision: 1,
        files: inputPlanRequestSchema.parse(options?.json).files,
        state: 'open',
        completed: [],
      };
      return Promise.resolve(plan);
    }
    if (requestPath.endsWith('/files/0')) {
      expect.assert(plan);
      const [file] = plan.files;
      expect.assert(file);
      return Promise.resolve({ uploaded: 0, sha256: file.sha256 });
    }
    return Promise.resolve({
      key: 'sealed/inputs',
      bytes: 100,
      sha256: 'a'.repeat(64),
      revision: 1,
    });
  });
  const result = await setupEvaluation(
    { profile: 'default', allowLoopbackHttp: false },
    { config: path, inputManifest: join(directory, 'inputs.json') },
  );
  const written: unknown = JSON.parse(await readFile(path, 'utf8'));
  const persisted = evaluationSetupConfigSchema.parse(authored);
  expect(written).toStrictEqual(authored);
  expect(JSON.stringify(createBody)).not.toContain('$schema');
  const lock = await readLocalJson(result.lock_path, evalLockSchema);
  const entry = lock.entries.find((candidate) => candidate.organization_id === id);
  expect.assert(entry);
  expect(entry.config_sha256).toBe(
    canonicalJson(toJsonValue({ ...persisted, evaluation_id: id })).hash,
  );
  expect(entry.config_sha256).not.toBe(
    canonicalJson(toJsonValue({ ...authored, evaluation_id: id })).hash,
  );
});

/** Read a JSON fixture and assert it is an object so tests can spread it. */
const objectFixture = async (path: string) => {
  const value = parseJson(await readFile(path, 'utf8'));
  expect.assert(isJsonObject(value));
  return value;
};

/** A valid committed lock entry, overridable per test. */
const lockEntry = (overrides: Record<string, unknown> = {}) => ({
  origin: 'https://api.malmhq.com',
  organization_id: id,
  config: 'eval.json',
  evaluation_id: id,
  revision: 1,
  config_sha256: 'a'.repeat(64),
  input_reference: {
    key: 'sealed/inputs',
    bytes: 100,
    sha256: 'a'.repeat(64),
    revision: 1,
  },
  files: [],
  connections: {},
  observations: {},
  ...overrides,
});

/** A definition the mocked API returns, already carrying the server-owned id. */
const storedDefinition = (config: Record<string, unknown>, revision: number) => ({
  id,
  org_id: id,
  name: config['name'],
  config: { ...config, evaluation_id: id },
  revision: revision,
  created_by: { kind: 'api-key', id: 'fixture-key' },
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
});

test('a connection pin applies only while the authored connection and field still match', () => {
  const pin = {
    name: 'linear-read',
    field: 'api_token',
    id: '20000000-0000-4000-8000-000000000010',
    revision: 3,
  };
  const [starterScenario] = evaluationStarter.scenarios;
  expect.assert(starterScenario);
  const authoredBase = evaluationSetupConfigSchema.parse({
    ...evaluationStarter,
    env: {
      ...evaluationStarter.env,
      LINEAR_TOKEN: { kind: 'connection', name: 'linear-read', field: 'api_token' },
    },
  });
  const authored = evalConfigDraftSchema.parse({
    ...authoredBase,
    scenarios: [{ ...authoredBase.scenarios[0], observation: observationFixture }],
  });
  const pinned = applyConnectionPins(authored, {
    connections: { LINEAR_TOKEN: pin },
    observations: { [starterScenario.id]: pin },
  });
  const [pinnedScenario] = pinned.scenarios;
  expect.assert(pinnedScenario);
  expect(pinned.env?.['LINEAR_TOKEN']).toStrictEqual({
    kind: 'connection',
    name: 'linear-read',
    field: 'api_token',
    id: pin.id,
    revision: pin.revision,
  });
  expect(pinnedScenario.observation?.read_connection).toStrictEqual({
    kind: 'connection',
    name: 'linear-read',
    field: 'api_token',
    id: pin.id,
    revision: pin.revision,
  });

  expect.assert(pinnedScenario.observation);
  const renamed = applyConnectionPins(
    {
      ...authored,
      env: {
        ...authored.env,
        LINEAR_TOKEN: { kind: 'connection', name: 'linear-write', field: 'api_token' },
      },
      scenarios: [
        {
          ...pinnedScenario,
          observation: {
            ...pinnedScenario.observation,
            read_connection: { kind: 'connection', name: 'linear-read', field: 'other_field' },
          },
        },
      ],
    },
    { connections: { LINEAR_TOKEN: pin }, observations: { [pinnedScenario.id]: pin } },
  );
  const [renamedScenario] = renamed.scenarios;
  expect.assert(renamedScenario);
  expect(renamed.env?.['LINEAR_TOKEN']).toStrictEqual({
    kind: 'connection',
    name: 'linear-write',
    field: 'api_token',
  });
  expect(renamedScenario.observation?.read_connection).toStrictEqual({
    kind: 'connection',
    name: 'linear-read',
    field: 'other_field',
  });
});

test('setup ignores lock entries for another origin, organization or config file and keeps them', async () => {
  const path = join(directory, 'eval.json');
  const lockPath = join(directory, '.malm', 'eval.lock.json');
  const foreign = [
    lockEntry({ organization_id: '20000000-0000-4000-8000-0000000000aa' }),
    lockEntry({ origin: 'https://staging.example.invalid' }),
    lockEntry({ config: 'other.json' }),
  ];
  await mkdir(join(directory, '.malm'), { recursive: true });
  await writeFile(lockPath, JSON.stringify({ schema_version: 1, entries: foreign }));
  let creates = 0;
  let plan: {
    id: string;
    revision: number;
    files: { path: string; bytes: number; sha256: string }[];
    state: string;
    completed: number[];
  } | null = null;
  let definition: unknown;
  api.read.mockImplementation((_origin, _key, requestPath) =>
    Promise.resolve(requestPath.includes('/uploads') ? plan : definition),
  );
  api.write.mockImplementation(async (_origin, _key, requestPath, _schema, options) => {
    if (requestPath.endsWith('/evaluations')) {
      creates++;
      // Simulate a concurrent setup for another configuration writing its entry.
      const current = await readLocalJson(lockPath, evalLockSchema);
      await writeFile(
        lockPath,
        JSON.stringify({
          ...current,
          entries: [...current.entries, lockEntry({ config: 'concurrent.json' })],
        }),
      );
      const body = evaluationWriteSchema.parse(options?.json);
      definition = storedDefinition(body.config, 1);
      return definition;
    }
    if (requestPath.endsWith('/uploads')) {
      plan = {
        id: id,
        revision: 1,
        files: inputPlanRequestSchema.parse(options?.json).files,
        state: 'open',
        completed: [],
      };
      return plan;
    }
    if (requestPath.endsWith('/files/0')) {
      expect.assert(plan);
      const [file] = plan.files;
      expect.assert(file);
      return { uploaded: 0, sha256: file.sha256 };
    }
    return {
      key: 'sealed/inputs',
      bytes: 100,
      sha256: 'a'.repeat(64),
      revision: 1,
    };
  });
  const result = await setupEvaluation(
    { profile: 'default', allowLoopbackHttp: false },
    { config: path, inputManifest: join(directory, 'inputs.json') },
  );
  expect(creates).toBe(1);
  const lock = await readLocalJson(result.lock_path, evalLockSchema);
  expect(lock.entries).toHaveLength(foreign.length + 2);
  for (const entry of foreign) {
    expect(lock.entries).toContainEqual(entry);
  }
  expect(lock.entries).toContainEqual(lockEntry({ config: 'concurrent.json' }));
  expect(lock.entries).toContainEqual(
    expect.objectContaining({ origin: 'https://api.malmhq.com', config: 'eval.json' }),
  );
});

test('an update merges the stored connection pin into the request body', async () => {
  const path = join(directory, 'eval.json');
  const pin = {
    name: 'linear-read',
    field: 'api_token',
    id: '20000000-0000-4000-8000-000000000010',
    revision: 3,
  };
  const pinnedReference = { kind: 'connection', ...pin };
  const previousConfig = {
    ...(await objectFixture(path)),
    env: {
      DEEPSEEK_API_KEY: { kind: 'env', from_env: 'DEEPSEEK_API_KEY' },
      LINEAR_TOKEN: pinnedReference,
    },
  };
  await mkdir(join(directory, '.malm'), { recursive: true });
  await writeFile(
    join(directory, '.malm', 'eval.lock.json'),
    JSON.stringify({
      schema_version: 1,
      entries: [
        lockEntry({
          config_sha256: canonicalJson(toJsonValue({ ...previousConfig, evaluation_id: id })).hash,
          connections: { LINEAR_TOKEN: pin },
        }),
      ],
    }),
  );
  const authored = {
    ...(await objectFixture(path)),
    env: {
      DEEPSEEK_API_KEY: { kind: 'env', from_env: 'DEEPSEEK_API_KEY' },
      LINEAR_TOKEN: { kind: 'connection', name: 'linear-read', field: 'api_token' },
    },
    settings: { repetitions: 1, concurrency: 2 },
  };
  await writeFile(path, JSON.stringify(authored));
  const pinnedConfig = { ...authored, env: { ...authored.env, LINEAR_TOKEN: pinnedReference } };
  let current = storedDefinition(previousConfig, 1);
  let update: unknown;
  let plan: {
    id: string;
    revision: number;
    files: { path: string; bytes: number; sha256: string }[];
    state: string;
    completed: number[];
  } | null = null;
  api.read.mockImplementation((_origin, _key, requestPath) =>
    Promise.resolve(requestPath.includes('/uploads') ? plan : current),
  );
  api.write.mockImplementation((_origin, _key, requestPath, _schema, options) => {
    if (requestPath.endsWith('/connections')) {
      return Promise.resolve({ items: [] });
    }
    if (requestPath.endsWith(`/evaluations/${id}`)) {
      update = options?.json;
      const body = evaluationUpdateSchema.parse(options?.json);
      current = storedDefinition(body.config, 2);
      return Promise.resolve(current);
    }
    if (requestPath.endsWith('/uploads')) {
      plan = {
        id: id,
        revision: 2,
        files: inputPlanRequestSchema.parse(options?.json).files,
        state: 'open',
        completed: [],
      };
      return Promise.resolve(plan);
    }
    if (requestPath.endsWith('/files/0')) {
      expect.assert(plan);
      const [file] = plan.files;
      expect.assert(file);
      return Promise.resolve({ uploaded: 0, sha256: file.sha256 });
    }
    return Promise.resolve({
      key: 'sealed/inputs',
      bytes: 100,
      sha256: 'a'.repeat(64),
      revision: 2,
    });
  });
  const result = await setupEvaluation(
    { profile: 'default', allowLoopbackHttp: false },
    { config: path, inputManifest: join(directory, 'inputs.json') },
  );
  expect(update).toStrictEqual({
    config: { ...pinnedConfig, evaluation_id: id },
    expected_revision: 1,
  });
  const lock = await readLocalJson(result.lock_path, evalLockSchema);
  expect(lock.entries).toStrictEqual([
    {
      origin: 'https://api.malmhq.com',
      organization_id: id,
      config: 'eval.json',
      evaluation_id: id,
      revision: 2,
      config_sha256: canonicalJson(toJsonValue({ ...pinnedConfig, evaluation_id: id })).hash,
      input_reference: {
        key: 'sealed/inputs',
        bytes: 100,
        sha256: 'a'.repeat(64),
        revision: 2,
      },
      files: [
        {
          path: 'fixture.txt',
          bytes: Buffer.byteLength('original input'),
          sha256: createHash('sha256').update('original input').digest('hex'),
        },
      ],
      connections: { LINEAR_TOKEN: pin },
      observations: {},
    },
  ]);
});

test('two configurations in one directory keep separate lock entries and complete one .gitignore', async () => {
  const fixture = await objectFixture(join(directory, 'eval.json'));
  const first = { ...fixture, name: 'First' };
  const second = { ...fixture, name: 'Second' };
  await writeFile(join(directory, 'a.json'), JSON.stringify(first));
  await writeFile(join(directory, 'b.json'), JSON.stringify(second));
  // A pre-existing user .gitignore keeps its lines and gains only the missing patterns.
  const gitignore = join(directory, '.malm', '.gitignore');
  await mkdir(join(directory, '.malm'), { recursive: true });
  await writeFile(gitignore, '*.env\nkeep-me\n');
  let creates = 0;
  let plan: {
    id: string;
    revision: number;
    files: { path: string; bytes: number; sha256: string }[];
    state: string;
    completed: number[];
  } | null = null;
  let definition: unknown;
  api.read.mockImplementation((_origin, _key, requestPath) =>
    Promise.resolve(requestPath.includes('/uploads') ? plan : definition),
  );
  api.write.mockImplementation((_origin, _key, requestPath, _schema, options) => {
    if (requestPath.endsWith('/evaluations')) {
      creates++;
      const body = evaluationWriteSchema.parse(options?.json);
      definition = storedDefinition(body.config, 1);
      return Promise.resolve(definition);
    }
    if (requestPath.endsWith('/uploads')) {
      plan = {
        id: id,
        revision: 1,
        files: inputPlanRequestSchema.parse(options?.json).files,
        state: 'open',
        completed: [],
      };
      return Promise.resolve(plan);
    }
    if (requestPath.endsWith('/files/0')) {
      expect.assert(plan);
      const [file] = plan.files;
      expect.assert(file);
      return Promise.resolve({ uploaded: 0, sha256: file.sha256 });
    }
    return Promise.resolve({
      key: 'sealed/inputs',
      bytes: 100,
      sha256: 'a'.repeat(64),
      revision: 1,
    });
  });
  const account = { profile: 'default', allowLoopbackHttp: false };
  await setupEvaluation(account, {
    config: join(directory, 'a.json'),
    inputManifest: join(directory, 'inputs.json'),
  });
  expect(await readFile(gitignore, 'utf8')).toBe(
    '*.env\nkeep-me\n*.lock.pending\n*.tmp\n*.json.lock\n',
  );
  // The local-only ignore list belongs to the configuration directory and keeps its lines.
  const completed = await readFile(gitignore, 'utf8');
  const result = await setupEvaluation(account, {
    config: join(directory, 'b.json'),
    inputManifest: join(directory, 'inputs.json'),
  });
  expect(creates).toBe(2);
  expect(await readFile(gitignore, 'utf8')).toBe(completed);
  const lock = await readLocalJson(result.lock_path, evalLockSchema);
  expect(lock.entries.map((entry) => entry.config).sort()).toStrictEqual(['a.json', 'b.json']);
});

test('two concurrent setups in one directory keep both lock entries', async () => {
  const fixture = await objectFixture(join(directory, 'eval.json'));
  await writeFile(join(directory, 'a.json'), JSON.stringify({ ...fixture, name: 'First' }));
  await writeFile(join(directory, 'b.json'), JSON.stringify({ ...fixture, name: 'Second' }));
  type Plan = {
    id: string;
    revision: number;
    files: { path: string; bytes: number; sha256: string }[];
    state: string;
    completed: number[];
  };
  const plans = new Map<string, Plan>();
  let creates = 0;
  let completions = 0;
  let releaseSeal: (() => void) | undefined;
  // Hold both setups at their seal step so both then read the lock from the same
  // pre-update state; without the exclusive guard the later write drops an entry.
  const bothSealed = new Promise<void>((resolve) => {
    releaseSeal = resolve;
  });
  api.read.mockImplementation(() => Promise.resolve(null));
  api.write.mockImplementation(async (_origin, _key, requestPath, _schema, options) => {
    if (requestPath.endsWith('/evaluations')) {
      creates++;
      const body = evaluationWriteSchema.parse(options?.json);
      return storedDefinition(body.config, 1);
    }
    if (requestPath.endsWith('/uploads')) {
      const plan = {
        id: randomUUID(),
        revision: 1,
        files: inputPlanRequestSchema.parse(options?.json).files,
        state: 'open',
        completed: [],
      };
      plans.set(plan.id, plan);
      return plan;
    }
    const upload = /\/uploads\/([^/]+)\/files\/(\d+)$/u.exec(requestPath);
    if (upload) {
      const plan = plans.get(upload[1] ?? '');
      expect.assert(plan);
      const index = Number(upload[2]);
      const file = plan.files[index];
      expect.assert(file);
      return { uploaded: index, sha256: file.sha256 };
    }
    if (requestPath.endsWith('/complete')) {
      completions++;
      if (completions === 2) {
        releaseSeal?.();
      }
      await bothSealed;
      return {
        key: 'sealed/inputs',
        bytes: 100,
        sha256: 'a'.repeat(64),
        revision: 1,
      };
    }
    throw new Error(`Unexpected write ${requestPath}`);
  });
  const account = { profile: 'default', allowLoopbackHttp: false };
  const [first, second] = await Promise.all([
    setupEvaluation(account, {
      config: join(directory, 'a.json'),
      inputManifest: join(directory, 'inputs.json'),
    }),
    setupEvaluation(account, {
      config: join(directory, 'b.json'),
      inputManifest: join(directory, 'inputs.json'),
    }),
  ]);
  expect({ creates, first: first.evaluation_id, second: second.evaluation_id }).toStrictEqual({
    creates: 2,
    first: id,
    second: id,
  });
  const lock = await readLocalJson(first.lock_path, evalLockSchema);
  expect(lock.entries.map((entry) => entry.config).sort()).toStrictEqual(['a.json', 'b.json']);
});

test('an unfinished setup for one configuration does not block another in the same directory', async () => {
  const authored = evaluationSetupConfigSchema.parse(evaluationStarter);
  const second = { ...authored, name: 'Second configuration' };
  await writeFile(join(directory, 'a.json'), JSON.stringify(authored));
  await writeFile(join(directory, 'b.json'), JSON.stringify(second));
  let plan: {
    id: string;
    revision: number;
    files: { path: string; bytes: number; sha256: string }[];
    state: string;
    completed: number[];
  } | null = null;
  let definition: unknown;
  let failCreate = true;
  api.read.mockImplementation((_origin, _key, requestPath) =>
    Promise.resolve(requestPath.includes('/uploads') ? plan : definition),
  );
  api.write.mockImplementation((_origin, _key, requestPath, _schema, options) => {
    if (requestPath.endsWith('/evaluations')) {
      if (failCreate) {
        failCreate = false;
        return Promise.reject(new Error('transport failed after the request'));
      }
      const body = evaluationWriteSchema.parse(options?.json);
      definition = storedDefinition(body.config, 1);
      return Promise.resolve(definition);
    }
    if (requestPath.endsWith('/uploads')) {
      plan = {
        id: id,
        revision: 1,
        files: inputPlanRequestSchema.parse(options?.json).files,
        state: 'open',
        completed: [],
      };
      return Promise.resolve(plan);
    }
    if (requestPath.endsWith('/files/0')) {
      expect.assert(plan);
      const [file] = plan.files;
      expect.assert(file);
      return Promise.resolve({ uploaded: 0, sha256: file.sha256 });
    }
    return Promise.resolve({
      key: 'sealed/inputs',
      bytes: 100,
      sha256: 'a'.repeat(64),
      revision: 1,
    });
  });
  const account = { profile: 'default', allowLoopbackHttp: false };
  // The first configuration leaves an unfinished operation where the CLI retains it.
  await expect(
    setupEvaluation(account, {
      config: join(directory, 'a.json'),
      inputManifest: join(directory, 'inputs.json'),
    }),
  ).rejects.toMatchObject({
    code: 'SETUP_INCOMPLETE',
    details: { outcome: 'uncertain' },
  });
  const pending = evalPendingPath(directory, 'a.json');
  const pendingBytes = await readFile(pending);
  const result = await setupEvaluation(account, {
    config: join(directory, 'b.json'),
    inputManifest: join(directory, 'inputs.json'),
  });
  expect(result.evaluation_id).toBe(id);
  expect(await readFile(pending)).toStrictEqual(pendingBytes);
});

test('setup refuses an update when the stored definition differs from the lock entry', async () => {
  const path = join(directory, 'eval.json');
  const resolvedPath = await realpath(path);
  const authored = await objectFixture(path);
  const otherConfig = {
    ...authored,
    name: 'A different stored definition',
  };
  await mkdir(join(directory, '.malm'), { recursive: true });
  // The lock records the hash of the last synchronized definition; the stored
  // definition no longer matches it, as a hand-edited or merge-conflicted
  // evaluation_id would.
  await writeFile(
    join(directory, '.malm', 'eval.lock.json'),
    JSON.stringify({
      schema_version: 1,
      entries: [
        lockEntry({
          config_sha256: canonicalJson(toJsonValue({ ...authored, evaluation_id: id })).hash,
        }),
      ],
    }),
  );
  let update: unknown;
  const stored = evaluationSchema.parse(storedDefinition(otherConfig, 1));
  api.read.mockImplementation(() => Promise.resolve(stored));
  api.write.mockImplementation((_origin, _key, _requestPath, _schema, options) => {
    update = options?.json;
    return Promise.resolve({});
  });
  const conflict = await setupEvaluation(
    { profile: 'default', allowLoopbackHttp: false },
    { config: path, inputManifest: join(directory, 'inputs.json') },
  ).catch((error: unknown) => error);
  if (!(conflict instanceof CliError)) {
    throw new Error('a stored-definition mismatch must fail with a setup conflict');
  }
  expect({
    code: conflict.code,
    message: conflict.message,
    hint: conflict.hint,
    retryable: conflict.retryable,
    exitCode: conflict.exitCode,
    details: conflict.details,
  }).toStrictEqual({
    code: 'SETUP_CONFLICT',
    message:
      'The cloud revision or stored definition differs from this local lock entry. Read the newer cloud definition before updating.',
    hint: `Read the newer cloud definition with malm eval show --evaluation ${id} before removing the .malm/eval.lock.json entry, then run malm eval setup --evaluation ${id} to update the existing evaluation.`,
    retryable: false,
    exitCode: 1,
    details: {
      stage: 'read_lock',
      config_path: resolvedPath,
      outcome: 'not_submitted',
      // Read the newer definition instead of retrying the same conflicting setup.
      next_action: {
        argv: [
          'malm',
          '--api-origin',
          'https://api.malmhq.com',
          '--profile',
          'default',
          '--org',
          id,
          'eval',
          'show',
          '--evaluation',
          id,
        ],
        cwd: process.cwd(),
      },
    },
  });
  expect(update).toBeUndefined();
  // The hash guard runs before any connection prompt.
  expect(connections.attach).not.toHaveBeenCalled();
});

test('a locked evaluation the server no longer returns is a conflict, not a rejection', async () => {
  const path = join(directory, 'eval.json');
  const resolvedPath = await realpath(path);
  const authored = await objectFixture(path);
  await mkdir(join(directory, '.malm'), { recursive: true });
  await writeFile(
    join(directory, '.malm', 'eval.lock.json'),
    JSON.stringify({
      schema_version: 1,
      entries: [
        lockEntry({
          config_sha256: canonicalJson(toJsonValue({ ...authored, evaluation_id: id })).hash,
        }),
      ],
    }),
  );
  api.read.mockRejectedValue(new ApiHttpError(404));
  const conflict = await setupEvaluation(
    { profile: 'default', allowLoopbackHttp: false },
    { config: path, inputManifest: join(directory, 'inputs.json'), evaluation: id },
  ).catch((error: unknown) => error);
  if (!(conflict instanceof CliError)) {
    throw new Error('a deleted locked evaluation must fail with a setup conflict');
  }
  // The evaluation is gone, so removing the stale entry and creating again is the
  // only recovery; pointing at --evaluation would repeat the same 404.
  expect({
    code: conflict.code,
    message: conflict.message,
    hint: conflict.hint,
    retryable: conflict.retryable,
    exitCode: conflict.exitCode,
    details: conflict.details,
  }).toStrictEqual({
    code: 'SETUP_CONFLICT',
    message: 'The locked evaluation no longer exists on the server.',
    hint: 'Remove the .malm/eval.lock.json entry for this configuration, then run malm eval setup without --evaluation to create a new evaluation.',
    retryable: false,
    exitCode: 1,
    details: {
      stage: 'read_lock',
      config_path: resolvedPath,
      outcome: 'not_submitted',
      // The retry drops the deleted evaluation instead of repeating the same 404.
      next_action: {
        argv: [
          'malm',
          '--api-origin',
          'https://api.malmhq.com',
          '--profile',
          'default',
          '--org',
          id,
          'eval',
          'setup',
          '--config',
          resolvedPath,
          '--input',
          'fixture.txt',
        ],
        cwd: process.cwd(),
      },
    },
  });
  expect(api.write).not.toHaveBeenCalled();
  expect(connections.attach).not.toHaveBeenCalled();
});
