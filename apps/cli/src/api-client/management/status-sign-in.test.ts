import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCli } from '../../cli.ts';
import type * as Client from '../client.ts';

const identity = vi.hoisted(() => vi.fn());
vi.mock('../client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  readIdentity: identity,
}));

vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    getPassword = () => Promise.resolve(null);
  },
}));

const packageRoot = join(import.meta.dirname, '../../..');
let project: string;
beforeEach(async () => {
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('MALM_API_KEY', undefined);
  vi.stubEnv('MALM_API_ORIGIN', 'https://api.malmhq.com');
  const home = await mkdtemp(join(tmpdir(), 'malm-status-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('MALM_HOME', join(home, 'home'));
  project = join(home, 'project');
  await mkdir(project);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const status = async () => {
  const stdout: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  await createCli(packageRoot).parseAsync(['--json', 'status', '--project-dir', project], {
    from: 'user',
  });
  const output: unknown = JSON.parse(stdout.join(''));
  return output;
};

test('once signed in, status points at setup instead of asking to verify access', async () => {
  const fixture = join(import.meta.dirname, '../../../../../fixtures/local-eval-run/pass');
  await cp(fixture, project, { recursive: true });
  // eval.lock.json, not eval.json, carries the evaluation id.
  const config = await readFile(join(fixture, 'eval.json'), 'utf8');
  await writeFile(
    join(project, 'eval.json'),
    config.replace(/^\s*"evaluation_id": [^\n]*\n/mu, ''),
  );
  vi.stubEnv('MALM_API_KEY', 'fixture-only-key');
  const organization = { id: '20000000-0000-4000-8000-000000000001', status: 'active' };
  identity.mockResolvedValue({ actor: { kind: 'api-key', id: 'key_fixture' }, organization });
  expect(await status()).toMatchObject({
    data: {
      configuration: { status: 'valid' },
      api_access: { status: 'signed_in', organization },
      next: 'Review the configuration and inputs before synchronization or preview. Status has not checked input bytes or the cloud revision.',
      next_action: {
        argv: [
          'malm',
          '--api-origin',
          'https://api.malmhq.com',
          '--profile',
          'default',
          'eval',
          'setup',
          '--config',
          join(await realpath(project), 'eval.json'),
        ],
        actor: 'agent',
      },
      setup_action: null,
    },
  });
});

test('malm status reports sign-in with its next step and the Node.js runtime', async () => {
  const stdout: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  await createCli(packageRoot).parseAsync(['--json', 'status', '--project-dir', project], {
    from: 'user',
  });
  const engines: unknown = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  expect(engines).toMatchObject({ engines: { node: '>=22.14' } });
  expect(JSON.parse(stdout.join(''))).toMatchObject({
    ok: true,
    data: {
      api_access: {
        status: 'failed',
        code: 'NOT_SIGNED_IN',
        hint: 'Sign in with: malm --api-origin https://api.malmhq.com --profile default login\nAgents: supply MALM_API_KEY through an approved secret environment.',
        next_action: {
          argv: ['malm', '--api-origin', 'https://api.malmhq.com', '--profile', 'default', 'login'],
          actor: 'user',
        },
      },
      runtime: { node: process.versions.node, required: '>=22.14', supported: true },
    },
  });
});
