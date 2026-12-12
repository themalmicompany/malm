import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, writeFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Account from '../../account.ts';
import type * as ApiClient from '../../client.ts';
import type * as Secrets from '../../secrets/setup.ts';
import {
  evaluationSetupConfigSchema,
  evaluationWriteSchema,
  inputPlanRequestSchema,
} from '@malm/eval-contracts';
import { readLocalJson } from '../../files/local.ts';
import { canonicalJson, isJsonObject, parseJson, toJsonValue } from '@malm/contracts';
import { CliError } from '../../../errors.ts';
import { setupEvaluation } from './setup.ts';
import { setupOptionsSchema, evalLockSchema } from './setup.schema.ts';
import { evalPendingPath } from './lock.ts';
import { id } from './setup-lock.fixture.ts';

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

test('a changed eval.json after an interrupted setup has a way out that discards the receipt', async () => {
  let uploadFails = true;
  let creates = 0;
  let definition: unknown;
  let plan: unknown = null;
  api.read.mockImplementation((_origin, _key, path) =>
    Promise.resolve(path.includes('/uploads') ? plan : definition),
  );
  api.write.mockImplementation((_origin, _key, path) => {
    const { json, stream } = writeOptions() ?? {};
    if (path.endsWith('/evaluations')) {
      creates++;
      const body = evaluationWriteSchema.parse(json);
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
        files: inputPlanRequestSchema.parse(json).files,
        state: 'open',
        completed: [],
      };
      return Promise.resolve(plan);
    }
    if (uploadFails) {
      stream?.destroy();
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
  api.write.mockImplementation((_origin, _key, path) => {
    const { json, stream } = writeOptions() ?? {};
    if (path.endsWith('/evaluations')) {
      creates++;
      const body = evaluationWriteSchema.parse(json);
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
        files: inputPlanRequestSchema.parse(json).files,
        state: 'open',
        completed: [],
      };
      return Promise.resolve(plan);
    }
    if (path.endsWith('/files/0')) {
      uploads++;
      stream?.destroy();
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
  api.write.mockImplementation((_origin, _key, requestPath) => {
    const { json } = writeOptions() ?? {};
    if (requestPath.endsWith('/evaluations')) {
      createBody = json;
      const body = evaluationWriteSchema.parse(json);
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
