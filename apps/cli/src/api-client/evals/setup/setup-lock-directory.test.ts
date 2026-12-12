import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Account from '../../account.ts';
import type * as ApiClient from '../../client.ts';
import type * as Secrets from '../../secrets/setup.ts';
import {
  evaluationSchema,
  evaluationSetupConfigSchema,
  evaluationWriteSchema,
  inputPlanRequestSchema,
} from '@malm/eval-contracts';
import { readLocalJson } from '../../files/local.ts';
import { ApiHttpError } from '../../client.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { CliError } from '../../../errors.ts';
import { setupEvaluation } from './setup.ts';
import { evalLockSchema } from './setup.schema.ts';
import { evalPendingPath } from './lock.ts';
import { evaluationStarter } from './starter.ts';
import { id, lockEntry, objectFixture, storedDefinition } from './setup-lock.fixture.ts';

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
  api.write.mockImplementation((_origin, _key, requestPath) => {
    const { json } = writeOptions() ?? {};
    if (requestPath.endsWith('/evaluations')) {
      creates++;
      const body = evaluationWriteSchema.parse(json);
      definition = storedDefinition(body.config, 1);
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
  // Hold both setups at their seal step so both then read the lock from the same
  // pre-update state; without the exclusive guard the later write drops an entry.
  const bothSealed = Promise.withResolvers<undefined>();
  api.read.mockImplementation(() => Promise.resolve(null));
  api.write.mockImplementation(async (_origin, _key, requestPath) => {
    const { json } = writeOptions() ?? {};
    if (requestPath.endsWith('/evaluations')) {
      creates++;
      const body = evaluationWriteSchema.parse(json);
      return storedDefinition(body.config, 1);
    }
    if (requestPath.endsWith('/uploads')) {
      const plan = {
        id: randomUUID(),
        revision: 1,
        files: inputPlanRequestSchema.parse(json).files,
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
        bothSealed.resolve(undefined);
      }
      await bothSealed.promise;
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
  api.write.mockImplementation((_origin, _key, requestPath) => {
    const { json } = writeOptions() ?? {};
    if (requestPath.endsWith('/evaluations')) {
      if (failCreate) {
        failCreate = false;
        return Promise.reject(new Error('transport failed after the request'));
      }
      const body = evaluationWriteSchema.parse(json);
      definition = storedDefinition(body.config, 1);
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
  api.write.mockImplementation(() => {
    update = writeOptions()?.json;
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
  // The hash guard runs before any secret prompt.
  expect(secrets.attach).not.toHaveBeenCalled();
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
  expect(secrets.attach).not.toHaveBeenCalled();
});
