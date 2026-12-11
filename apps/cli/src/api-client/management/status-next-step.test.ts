import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCli } from '../../cli.ts';
import { writeServerApiKey } from '../../server/api-key-file.ts';
import { writeServerState } from '../../server/state.ts';
import { evaluationStarterJson } from '../evals/setup/starter.ts';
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
const origin = 'http://127.0.0.1:3100';
const organization = { id: '20000000-0000-4000-8000-000000000001', status: 'active' };
let project: string;
beforeEach(async () => {
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('MALM_API_KEY', undefined);
  vi.stubEnv('MALM_API_ORIGIN', undefined);
  const home = await mkdtemp(join(tmpdir(), 'malm-status-next-'));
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

const run = async (...flags: string[]) => {
  const stdout: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  await createCli(packageRoot).parseAsync([...flags, 'status', '--project-dir', project], {
    from: 'user',
  });
  return stdout.join('');
};
const json = async (): Promise<unknown> => JSON.parse(await run('--json'));

const localServer = (extra: object = {}) =>
  writeServerState({
    schema_version: 2,
    runtime: 'k3d',
    cluster: 'malm',
    registry: 'malm-registry',
    registry_created: true,
    status: 'ready',
    port: 3100,
    origin,
    profile: 'local',
    ...extra,
  });
const signedIn = async () => {
  await writeServerApiKey('fixture-only-key');
  identity.mockResolvedValue({ actor: { kind: 'api-key', id: 'key_fixture' }, organization });
};

test('with no local server, status asks the person to run malm server up', async () => {
  const output = await json();
  expect(output).toMatchObject({
    data: { next_action: { argv: ['malm', 'server', 'up'], cwd: process.cwd(), actor: 'user' } },
  });
  const text =
    'Ask the person to run malm server up in their own terminal; it starts the local server and signs this CLI in';
  expect(JSON.stringify(output)).toContain(`"next":"No Malm server is set up. ${text}`);
  expect(JSON.stringify(output)).toContain('The agent must never run it.');
  expect(await run()).toContain(text);
});

test('signed in with no AI provider, status asks the person to run ai-providers add', async () => {
  await localServer();
  await signedIn();
  const output = await json();
  expect(output).toMatchObject({
    data: {
      next_action: {
        argv: ['malm', 'ai-providers', 'add', '<provider>'],
        cwd: process.cwd(),
        actor: 'user',
      },
    },
  });
  const text = 'Ask the person to run malm ai-providers add <provider>';
  expect(JSON.stringify(output)).toContain(text);
  expect(JSON.stringify(output)).toContain('the agent must never handle the key');
  expect(await run()).toContain(text);
});

test('signed in with a provider, status moves on to eval setup --init', async () => {
  await localServer({
    model_gateway_address: 'http://127.0.0.1:3200',
    controller_id: '20000000-0000-4000-8000-000000000003',
  });
  await signedIn();
  expect(await json()).toMatchObject({
    data: {
      next_action: {
        argv: [
          'malm',
          '--api-origin',
          origin,
          '--profile',
          'default',
          '--allow-loopback-http',
          'eval',
          'setup',
          '--init',
          '--config',
          join(await realpath(project), 'eval.json'),
        ],
        actor: 'agent',
      },
    },
  });
});

test('status says when eval.json still has the starter placeholders', async () => {
  await writeFile(join(project, 'eval.json'), evaluationStarterJson);
  const starter = await json();
  expect(starter).toMatchObject({ data: { starter_placeholders: true } });
  expect(JSON.stringify(starter)).toContain('still has the starter placeholders');
  await writeFile(
    join(project, 'eval.json'),
    evaluationStarterJson
      .replace('Replace this prompt', 'Look up an order')
      .replace('your-tool', 'get_order'),
  );
  const done = await json();
  expect(done).toMatchObject({ data: { starter_placeholders: false } });
  expect(JSON.stringify(done)).not.toContain('starter placeholders');
});
