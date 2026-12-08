import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCli } from '../../cli.ts';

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
