import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { toJsonValue } from '@malm/contracts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import { initializeEvaluation } from './initialize.ts';
import { inspectSkills } from '../../management/lifecycle.ts';
import { readLocalJson, writeLocalJson } from '../../files/local.ts';
import { setupOperationSchema } from './setup.schema.ts';

const packageRoot = resolve('apps/cli');
let directory: string;
beforeEach(async () => {
  vi.stubEnv('MALM_API_ORIGIN', 'https://api.malmhq.com');
  directory = await realpath(await mkdtemp(join(tmpdir(), 'malm-onboarding-')));
  vi.spyOn(process, 'cwd').mockReturnValue(directory);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

test.each([null, '20000000-0000-4000-8000-000000000002'])(
  'pending setup %s returns same-request recovery and preserves the pending lock file',
  async (evaluation) => {
    vi.stubEnv('MALM_API_ORIGIN', undefined);
    await initializeEvaluation(packageRoot);
    const path = join(directory, 'eval.json');
    const config = await readLocalJson(path, evaluationSetupConfigSchema);
    const operation = setupOperationSchema.parse({
      schema_version: 1,
      origin: 'http://127.0.0.1:3100',
      profile: 'retained',
      organization_id: '20000000-0000-4000-8000-000000000001',
      config_path: path,
      config,
      authored_config: config,
      files: [{ path: 'fixture.txt', bytes: 1, sha256: 'a'.repeat(64) }],
      stage: 'definition',
      evaluation_id: evaluation,
      expected_revision: null,
      upload_id: null,
    });
    const pending = join(directory, '.malm', 'eval.json.lock.pending');
    await writeLocalJson(pending, toJsonValue(operation));
    const original = await readFile(pending);
    const status = await inspectSkills(directory, packageRoot);
    const prefix = [
      'malm',
      '--api-origin',
      operation.origin,
      '--profile',
      operation.profile,
      '--org',
      operation.organization_id,
      '--allow-loopback-http',
    ];
    expect({
      pending: status.pending_synchronization,
      action: status.next_action,
      bytes: await readFile(pending),
    }).toStrictEqual({
      pending: {
        receipt_path: pending,
        stage: 'definition',
        evaluation_id: evaluation,
        matches_local_configuration: true,
        input_paths: ['fixture.txt'],
      },
      action: {
        argv: evaluation
          ? [
              ...prefix,
              'eval',
              'setup',
              '--config',
              path,
              '--input',
              'fixture.txt',
              '--resume',
              '--evaluation',
              evaluation,
            ]
          : [...prefix, 'eval', 'list'],
        cwd: directory,
      },
      bytes: original,
    });
    await writeLocalJson(path, toJsonValue({ ...config, name: 'Changed' }));
    const changed = await inspectSkills(directory, packageRoot);
    const wrongAccount = await inspectSkills(directory, packageRoot, 'eval.json', {
      profile: 'another',
      apiOrigin: 'https://other.example.com',
    });
    expect({
      changed: changed.next_action,
      scope: wrongAccount.scope_error,
      action: wrongAccount.next_action,
    }).toStrictEqual({ changed: null, scope: 'SETUP_SCOPE_INVALID', action: null });
  },
);

test('bare CLI welcomes newcomers while unknown commands still fail', async () => {
  const run = promisify(execFile);
  const cli = join(packageRoot, 'dist/index.js');
  const options = {
    cwd: directory,
    env: { PATH: process.env['PATH'], HOME: directory, MALM_API_KEY: '' },
    timeout: 10000,
  };
  const result = await run(process.execPath, [cli, '--json'], options);
  const envelope: unknown = JSON.parse(result.stdout);
  expect(envelope).toMatchObject({ ok: true });
  expect(result.stdout).toContain('malm eval setup --init');
  await expect(
    run(process.execPath, [cli, '--json', 'not-a-command'], options),
  ).rejects.toMatchObject({ code: 2 });
  expect(await readdir(directory)).toStrictEqual([]);
});
