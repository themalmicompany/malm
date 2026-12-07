import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import { initializeEvaluation } from './initialize.ts';
import { inspectSkills, setupAfterSkillRepair } from '../../management/lifecycle.ts';
import { readLocalJson, writeLocalJson } from '../../files/local.ts';
import { setupOptionsSchema, setupOperationSchema } from './setup.schema.ts';

const packageRoot = resolve('apps/cli');
const cloud = ['malm', '--api-origin', 'https://api.malmhq.com', '--profile', 'default'];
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

test('empty project status is read-only and distinguishes missing configuration from Skills', async () => {
  const status = await inspectSkills(directory, packageRoot);
  expect({
    skills_ready: status.skills_ready,
    configuration: status.configuration,
    last_synchronization: status.last_synchronization,
    api_access: status.api_access,
    execution: status.execution,
    input_bytes: status.input_bytes,
    next_action: status.next_action,
    files: await readdir(directory),
    has_overall_ready: 'ready' in status,
  }).toStrictEqual({
    skills_ready: false,
    configuration: {
      status: 'missing',
      path: join(directory, 'eval.json'),
      error_code: 'LOCAL_FILE_MISSING',
      validation: {
        code: 'LOCAL_FILE_MISSING',
        message: 'The selected local JSON file does not exist.',
        hint: 'Check the path or create the evaluation configuration before repeating the command.',
        details: { path: join(directory, 'eval.json') },
      },
    },
    last_synchronization: null,
    api_access: 'not_checked',
    execution: 'not_checked',
    input_bytes: 'not_checked',
    next_action: {
      argv: [...cloud, 'eval', 'setup', '--init', '--config', join(directory, 'eval.json')],
      cwd: directory,
    },
    files: [],
    has_overall_ready: false,
  });
});

test('missing setup returns an initialization action without installing files or contacting cloud', async () => {
  const operation = vi.fn();
  await expect(
    setupAfterSkillRepair(packageRoot, join(directory, 'eval.json'), operation),
  ).rejects.toMatchObject({
    code: 'EVAL_CONFIG_MISSING',
    details: {
      next_action: {
        argv: [...cloud, 'eval', 'setup', '--init', '--config', join(directory, 'eval.json')],
        cwd: directory,
      },
    },
  });
  expect({ calls: operation.mock.calls, files: await readdir(directory) }).toStrictEqual({
    calls: [],
    files: [],
  });
});

test('invalid JSON setup changes nothing on disk', async () => {
  await writeFile(join(directory, 'eval.json'), '{ "name": ');
  const operation = vi.fn();
  await expect(
    setupAfterSkillRepair(packageRoot, join(directory, 'eval.json'), operation),
  ).rejects.toMatchObject({ code: 'LOCAL_JSON_INVALID' });
  expect({ calls: operation.mock.calls, files: await readdir(directory) }).toStrictEqual({
    calls: [],
    files: ['eval.json'],
  });
});

test('with no origin and no local server, status and initialization still work and name no origin', async () => {
  vi.stubEnv('MALM_API_ORIGIN', undefined);
  vi.stubEnv('MALM_HOME', join(directory, '.malm-home'));
  const status = await inspectSkills(directory, packageRoot);
  expect(status.next_action?.argv).toStrictEqual([
    'malm',
    '--profile',
    'default',
    'eval',
    'setup',
    '--init',
    '--config',
    join(directory, 'eval.json'),
  ]);
  const draft = await initializeEvaluation(packageRoot);
  expect(draft.next_action).toBeNull();
  expect(draft.account_setup.instructions).toMatch(
    /^No Malm server is selected\. Start the local server with malm server up/u,
  );
});

test('offline initialization creates a validated starter and Skills without overwriting a draft', async () => {
  const result = await initializeEvaluation(packageRoot);
  const config = await readLocalJson(result.config_path, evaluationSetupConfigSchema);
  expect({
    status: result.status,
    name: config.name,
    model: config.agents[0]?.model,
    interface: config.interface,
    requirements: (config.scenarios[0]?.requirements ?? []).map((requirement) => requirement.kind),
    stale_sample: /context7/iu.test(await readFile(result.config_path, 'utf8')),
    review: result.review,
    verification: result.next_action,
    synchronization: result.setup_action,
    server_access: result.server_access,
    uploaded: result.uploaded,
    execution_submitted: result.execution_submitted,
  }).toStrictEqual({
    status: 'draft_created',
    name: 'Your MCP evaluation',
    model: 'claude-sonnet-5-5',
    interface: {
      kind: 'mcp-http',
      server_name: 'your-mcp-server',
      url: 'https://mcp.example.com/mcp',
    },
    requirements: ['mcp', 'call-limit'],
    stale_sample: false,
    review: [
      'Replace the placeholder company, MCP server and tool names with your own supported target, then review the task and requirements.',
      'The starter runs Claude Code with claude-sonnet-5-5; the server needs ANTHROPIC_API_KEY set. The MCP URL and tool name are placeholders to replace.',
      'Initialization makes no model calls. Executing the evaluation may incur provider charges.',
    ],
    verification: {
      argv: ['malm', '--api-origin', 'https://api.malmhq.com', '--profile', 'default', 'whoami'],
      cwd: directory,
    },
    synchronization: {
      argv: [
        'malm',
        '--api-origin',
        'https://api.malmhq.com',
        '--profile',
        'default',
        'eval',
        'setup',
        '--config',
        join(directory, 'eval.json'),
      ],
      cwd: directory,
    },
    server_access: 'not_checked',
    uploaded: false,
    execution_submitted: false,
  });
  const original = await readFile(result.config_path);
  await expect(initializeEvaluation(packageRoot)).rejects.toMatchObject({
    code: 'DRAFT_EXISTS',
  });
  expect(await readFile(result.config_path)).toStrictEqual(original);
  const status = await inspectSkills(directory, packageRoot);
  expect({
    skills_ready: status.skills_ready,
    configuration: status.configuration.status,
    last_synchronization: status.last_synchronization,
    execution: status.execution,
  }).toStrictEqual({
    skills_ready: true,
    configuration: 'valid',
    last_synchronization: null,
    execution: 'not_checked',
  });
});

test('initialization refuses a symlink without altering its target', async () => {
  const target = join(directory, 'original.json');
  await writeFile(target, 'preserved');
  await symlink(target, join(directory, 'eval.json'));
  await expect(initializeEvaluation(packageRoot)).rejects.toMatchObject({
    code: 'DRAFT_EXISTS',
  });
  expect(await readFile(target, 'utf8')).toBe('preserved');
});

test('last synchronization describes the lock entry without claiming fresh inputs or cloud state', async () => {
  // The lock entry names the origin; an environment origin would not match it.
  vi.stubEnv('MALM_API_ORIGIN', undefined);
  await initializeEvaluation(packageRoot);
  const path = join(directory, 'eval.json');
  const config = await readLocalJson(path, evaluationSetupConfigSchema);
  const evaluationId = '20000000-0000-4000-8000-000000000001';
  const organizationId = '20000000-0000-4000-8000-000000000002';
  const stored = { ...config, evaluation_id: evaluationId };
  await writeLocalJson(join(directory, '.malm', 'eval.lock.json'), {
    schema_version: 1,
    entries: [
      {
        origin: 'https://example.invalid',
        organization_id: organizationId,
        config: 'eval.json',
        evaluation_id: evaluationId,
        revision: 2,
        config_sha256: canonicalJson(toJsonValue(stored)).hash,
        input_reference: {
          key: 'inputs/manifest',
          bytes: 10,
          sha256: 'a'.repeat(64),
          revision: 2,
        },
        files: [],
        connections: {},
        observations: {},
      },
      {
        // Another configuration in the same directory is ignored for this file.
        origin: 'https://example.invalid',
        organization_id: organizationId,
        config: 'other.json',
        evaluation_id: '20000000-0000-4000-8000-000000000003',
        revision: 5,
        config_sha256: 'b'.repeat(64),
        input_reference: {
          key: 'other/inputs',
          bytes: 10,
          sha256: 'b'.repeat(64),
          revision: 5,
        },
        files: [],
        connections: {},
        observations: {},
      },
    ],
  });
  const original = await inspectSkills(directory, packageRoot);
  await writeLocalJson(path, toJsonValue({ ...config, name: 'Changed' }));
  const changed = await inspectSkills(directory, packageRoot);
  expect([original.last_synchronization, changed.last_synchronization]).toStrictEqual(
    [true, false].map((matches_local_configuration) => ({
      evaluation_id: evaluationId,
      revision: 2,
      matches_local_configuration,
      server_revision: 'not_checked',
    })),
  );
  expect(original.next_action?.argv).toStrictEqual([
    'malm',
    '--api-origin',
    'https://example.invalid',
    '--profile',
    'default',
    '--org',
    organizationId,
    'whoami',
  ]);
});

test('initialization creates a sibling draft beside a lock entry for another configuration', async () => {
  await initializeEvaluation(packageRoot);
  const config = await readLocalJson(join(directory, 'eval.json'), evaluationSetupConfigSchema);
  const organizationId = '20000000-0000-4000-8000-000000000002';
  await writeLocalJson(join(directory, '.malm', 'eval.lock.json'), {
    schema_version: 1,
    entries: [
      {
        origin: 'https://example.invalid',
        organization_id: organizationId,
        config: 'eval.json',
        evaluation_id: '20000000-0000-4000-8000-000000000001',
        revision: 1,
        config_sha256: canonicalJson(
          toJsonValue({ ...config, evaluation_id: '20000000-0000-4000-8000-000000000001' }),
        ).hash,
        input_reference: {
          key: 'inputs/manifest',
          bytes: 10,
          sha256: 'a'.repeat(64),
          revision: 1,
        },
        files: [],
        connections: {},
        observations: {},
      },
    ],
  });
  // The same configuration is retained; another configuration file is independent.
  await expect(initializeEvaluation(packageRoot, 'eval.json')).rejects.toMatchObject({
    code: 'DRAFT_RECEIPT_EXISTS',
  });
  const sibling = await initializeEvaluation(packageRoot, 'sibling.json');
  expect(sibling.config_path).toBe(join(directory, 'sibling.json'));
  expect(await readFile(join(directory, 'sibling.json'), 'utf8')).toContain('$schema');
});

test('initialization refuses synchronization and recovery options', () => {
  expect(
    [
      { init: true, resume: true },
      { init: true, input: ['fixture.txt'] },
      { init: true, evaluation: '20000000-0000-4000-8000-000000000001' },
    ].map((options) => setupOptionsSchema.safeParse(options).success),
  ).toStrictEqual([false, false, false]);
});

test('initialization preserves an unfinished setup receipt and creates no replacement draft', async () => {
  const pending = join(directory, '.malm', 'eval.json.lock.pending');
  await mkdir(join(directory, '.malm'), { recursive: true });
  await writeFile(pending, 'original retained request');
  await expect(initializeEvaluation(packageRoot)).rejects.toMatchObject({
    code: 'DRAFT_RECEIPT_EXISTS',
  });
  expect({
    files: await readdir(directory),
    retained: await readFile(pending, 'utf8'),
  }).toStrictEqual({
    files: ['.malm'],
    retained: 'original retained request',
  });
  // An unfinished setup for eval.json does not block a sibling configuration.
  const sibling = await initializeEvaluation(packageRoot, 'sibling.json');
  expect(sibling.config_path).toBe(join(directory, 'sibling.json'));
  expect(await readFile(pending, 'utf8')).toBe('original retained request');
});

test('initialization refuses the home directory before creating a file', async () => {
  const { homedir } = await import('node:os');
  vi.spyOn(process, 'cwd').mockReturnValue(homedir());
  await expect(initializeEvaluation(packageRoot)).rejects.toMatchObject({
    code: 'SKILL_PROJECT_REQUIRED',
  });
});

test('status reports an invalid lock file without silently treating the project as unsynchronized', async () => {
  await initializeEvaluation(packageRoot);
  await mkdir(join(directory, '.malm'), { recursive: true });
  await writeFile(join(directory, '.malm', 'eval.lock.json'), 'not JSON');
  const status = await inspectSkills(directory, packageRoot);
  expect({
    configuration: status.configuration.status,
    last_synchronization: status.last_synchronization,
    receipt_error: status.receipt_error,
    next_action: status.next_action,
  }).toStrictEqual({
    configuration: 'valid',
    last_synchronization: null,
    receipt_error: 'LOCAL_JSON_INVALID',
    next_action: null,
  });
});

test('a Skill conflict reports the draft that was created and preserves unmanaged content', async () => {
  const skill = join(directory, '.agents/skills/malm-eval-setup');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), 'unmanaged instructions');
  await expect(initializeEvaluation(packageRoot)).rejects.toMatchObject({
    code: 'SKILL_CONFLICT',
    details: {
      draft_created: true,
      config_path: join(directory, 'eval.json'),
      next_action: {
        argv: [...cloud, 'eval', 'setup', '--config', join(directory, 'eval.json')],
        cwd: directory,
      },
    },
  });
  expect({
    draft: (await readLocalJson(join(directory, 'eval.json'), evaluationSetupConfigSchema)).name,
    unmanaged: await readFile(join(skill, 'SKILL.md'), 'utf8'),
  }).toStrictEqual({
    draft: 'Your MCP evaluation',
    unmanaged: 'unmanaged instructions',
  });
});

test('initialization keeps selected account scope and separates access verification from synchronization', async () => {
  const account = {
    apiOrigin: 'http://127.0.0.1:3100',
    profile: 'team',
    org: '20000000-0000-4000-8000-000000000001',
    allowLoopbackHttp: true,
  };
  const result = await initializeEvaluation(packageRoot, 'eval.json', account);
  const prefix = [
    'malm',
    '--api-origin',
    account.apiOrigin,
    '--profile',
    account.profile,
    '--org',
    account.org,
    '--allow-loopback-http',
  ];
  expect({
    next: result.next_action,
    setup: result.setup_action,
    credential: result.account_setup.credential_action,
  }).toStrictEqual({
    next: { argv: [...prefix, 'whoami'], cwd: directory },
    setup: {
      argv: [...prefix, 'eval', 'setup', '--config', join(directory, 'eval.json')],
      cwd: directory,
    },
    credential: {
      argv: [...prefix, 'login', '--api-key-env', 'MALM_API_KEY'],
      cwd: directory,
    },
  });
});

test('invalid configuration reports safe field diagnostics without suggesting synchronization', async () => {
  await initializeEvaluation(packageRoot);
  const path = join(directory, 'eval.json');
  const config = await readLocalJson(path, evaluationSetupConfigSchema);
  await writeLocalJson(path, toJsonValue({ ...config, name: '' }));
  const status = await inspectSkills(directory, packageRoot);
  expect({
    fields: status.configuration.validation?.details?.['fields'],
    next: status.next_action,
    setup: status.setup_action,
  }).toStrictEqual({
    fields: [
      {
        path: ['name'],
        code: 'too_small',
        message: 'Too small: expected string to have >=1 characters',
      },
    ],
    next: null,
    setup: null,
  });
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
