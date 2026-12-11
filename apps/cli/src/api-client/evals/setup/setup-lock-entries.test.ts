import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Account from '../../account.ts';
import type * as ApiClient from '../../client.ts';
import type * as Secrets from '../../secrets/setup.ts';
import {
  evaluationSetupConfigSchema,
  evaluationUpdateSchema,
  evaluationWriteSchema,
  evalConfigDraftSchema,
  inputPlanRequestSchema,
} from '@malm/eval-contracts';
import { readLocalJson } from '../../files/local.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { setupEvaluation } from './setup.ts';
import { evalLockSchema } from './setup.schema.ts';
import { applyConnectionPins } from './lock.ts';
import { evaluationStarter } from './starter.ts';
import { id, lockEntry, objectFixture, storedDefinition } from './setup-lock.fixture.ts';

const observationFixture = {
  kind: 'linear_mtest_update',
  read_secret: { kind: 'secret', name: 'linear-read', field: 'api_token' },
  allocations: [
    { agent_index: 0, repetition: 1, issue_id: '20000000-0000-4000-8000-000000000002' },
  ],
} as const;

const secrets = vi.hoisted(() => ({ attach: vi.fn() }));
vi.mock('../../secrets/setup.ts', async (original) => {
  const actual = await original<typeof Secrets>();
  return {
    ...actual,
    attachSetupSecrets: async (...args: Parameters<typeof actual.attachSetupSecrets>) => {
      secrets.attach(...args);
      return actual.attachSetupSecrets(...args);
    },
  };
});
const api = vi.hoisted(() => ({
  read: vi.fn<(origin: string, key: string, path: string) => Promise<unknown>>(),
  write: vi.fn<(...args: Parameters<typeof ApiClient.requestApiJson>) => Promise<unknown>>(),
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
/** The options of the request the fake API is answering; read it before any await. */
const writeOptions = () => api.write.mock.lastCall?.[4];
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

test('a secret pin applies only while the authored secret and field still match', () => {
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
      LINEAR_TOKEN: { kind: 'secret', name: 'linear-read', field: 'api_token' },
    },
  });
  const authored = evalConfigDraftSchema.parse({
    ...authoredBase,
    scenarios: [{ ...authoredBase.scenarios[0], observation: observationFixture }],
  });
  const pinned = applyConnectionPins(authored, {
    secrets: { LINEAR_TOKEN: pin },
    observations: { [starterScenario.id]: pin },
  });
  const [pinnedScenario] = pinned.scenarios;
  expect.assert(pinnedScenario);
  expect(pinned.env?.['LINEAR_TOKEN']).toStrictEqual({
    kind: 'secret',
    name: 'linear-read',
    field: 'api_token',
    id: pin.id,
    revision: pin.revision,
  });
  expect(pinnedScenario.observation?.read_secret).toStrictEqual({
    kind: 'secret',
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
        LINEAR_TOKEN: { kind: 'secret', name: 'linear-write', field: 'api_token' },
      },
      scenarios: [
        {
          ...pinnedScenario,
          observation: {
            ...pinnedScenario.observation,
            read_secret: { kind: 'secret', name: 'linear-read', field: 'other_field' },
          },
        },
      ],
    },
    { secrets: { LINEAR_TOKEN: pin }, observations: { [pinnedScenario.id]: pin } },
  );
  const [renamedScenario] = renamed.scenarios;
  expect.assert(renamedScenario);
  expect(renamed.env?.['LINEAR_TOKEN']).toStrictEqual({
    kind: 'secret',
    name: 'linear-write',
    field: 'api_token',
  });
  expect(renamedScenario.observation?.read_secret).toStrictEqual({
    kind: 'secret',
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
  api.write.mockImplementation(async (_origin, _key, requestPath) => {
    const { json } = writeOptions() ?? {};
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
      const body = evaluationWriteSchema.parse(json);
      definition = storedDefinition(body.config, 1);
      return definition;
    }
    if (requestPath.endsWith('/uploads')) {
      plan = {
        id: id,
        revision: 1,
        files: inputPlanRequestSchema.parse(json).files,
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

test('an update merges the stored secret pin into the request body', async () => {
  const path = join(directory, 'eval.json');
  const pin = {
    name: 'linear-read',
    field: 'api_token',
    id: '20000000-0000-4000-8000-000000000010',
    revision: 3,
  };
  const pinnedReference = { kind: 'secret', ...pin };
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
          secrets: { LINEAR_TOKEN: pin },
        }),
      ],
    }),
  );
  const authored = {
    ...(await objectFixture(path)),
    env: {
      DEEPSEEK_API_KEY: { kind: 'env', from_env: 'DEEPSEEK_API_KEY' },
      LINEAR_TOKEN: { kind: 'secret', name: 'linear-read', field: 'api_token' },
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
  api.write.mockImplementation((_origin, _key, requestPath) => {
    const { json } = writeOptions() ?? {};
    if (requestPath.endsWith('/secrets')) {
      return Promise.resolve({ items: [] });
    }
    if (requestPath.endsWith(`/evaluations/${id}`)) {
      update = json;
      const body = evaluationUpdateSchema.parse(json);
      current = storedDefinition(body.config, 2);
      return Promise.resolve(current);
    }
    if (requestPath.endsWith('/uploads')) {
      plan = {
        id: id,
        revision: 2,
        files: inputPlanRequestSchema.parse(json).files,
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
      secrets: { LINEAR_TOKEN: pin },
      observations: {},
    },
  ]);
});
