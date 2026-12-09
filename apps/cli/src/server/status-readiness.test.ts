import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { helmImage } from './images.ts';
import { helmReleaseList } from './model-gateway.respond.fixture.ts';
import { serverStatus } from './operations.ts';
import {
  controllerImages,
  runningServer,
  seedKubeconfig,
  seedState,
} from './model-gateway.fixture.ts';

const gone = () =>
  Promise.resolve({ code: 1, stdout: '', stderr: 'Error: No such container: k3d-malm-server-0' });
/** No pods or nodes to report; any other call gets the running server's reply. */
const workloadReply = (argv: string[]) =>
  argv.at(-3) === 'pods' || argv.at(-3) === 'nodes'
    ? { stdout: JSON.stringify({ items: [] }) }
    : runningServer(argv);

/** A running cluster with its release; `plan` is whether the Claude plan's cluster Secret exists. */
const cluster =
  (plan = false) =>
  (argv: string[]) =>
    Promise.resolve({
      code: 0,
      stdout: '',
      stderr: '',
      ...(argv.includes('malm-claude-plan')
        ? { stdout: plan ? 'secret/malm-claude-plan\n' : '' }
        : argv.includes(helmImage) && argv.includes('list')
          ? helmReleaseList('deployed')
          : workloadReply(argv)),
    });
const running = cluster();
const planArgv = ['malm', 'ai-providers', 'add', 'claude-plan'];
const adminIdentity = { email: 'a@example.com', name: 'Ada', org: 'Acme' };
const up = ['malm', 'server', 'up'];
const addProvider = ['malm', 'ai-providers', 'add', '<provider>'];

describe('server status readiness', () => {
  beforeEach(async () => {
    vi.stubEnv('MALM_HOME', await mkdtemp(join(tmpdir(), 'malm-status-')));
    await seedKubeconfig();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('is null before the install finished', async () => {
    await seedState({ status: 'in_progress' });
    const { readiness } = await serverStatus({ run: running });
    expect(readiness).toBeNull();
  });

  test('is null when the cluster is not running, even with a ready record', async () => {
    await seedState({ admin: adminIdentity });
    const { readiness } = await serverStatus({ run: gone });
    expect(readiness).toBeNull();
  });

  test('is null, with no AI providers, when the cluster runs without the release', async () => {
    await seedState({
      model_config_secret_created: true,
      model_config_secret: 'malm-model-config',
    });
    const noRelease = (argv: string[]) =>
      argv.includes(helmImage) && argv.includes('list')
        ? Promise.resolve({ code: 0, stdout: '[]', stderr: '' })
        : running(argv);
    expect(await serverStatus({ run: noRelease })).toMatchObject({
      release: null,
      readiness: null,
      ai_providers: null,
    });
  });

  test('names each unmet item with its next command', async () => {
    await seedState({});
    const { readiness } = await serverStatus({ run: running });
    expect(readiness).toStrictEqual({
      admin_created: {
        ready: false,
        next: up,
      },
      trials_enabled: { ready: false, reason: 'AI_PROVIDER_MISSING', next: addProvider },
      node_image: { image: 'not-ready', apparmor: 'not-ready', next: up },
      claude_plan: { connected: false, next: planArgv },
    });
  });

  test('sends a keyless server with its images to ai-providers add, not server up', async () => {
    await seedState({ admin: adminIdentity, controller_images: controllerImages });
    const { readiness } = await serverStatus({ run: running });
    expect(readiness).toStrictEqual({
      admin_created: { ready: true, next: null },
      trials_enabled: { ready: false, reason: 'AI_PROVIDER_MISSING', next: addProvider },
      node_image: { image: 'ready', apparmor: 'not-ready', next: addProvider },
      claude_plan: { connected: false, next: planArgv },
    });
  });

  test('is all ready with the admin, trial controller, AppArmor and plan in place', async () => {
    await seedState({
      admin: adminIdentity,
      trial_apparmor: 'required',
      controller_id: '11111111-1111-4111-8111-111111111111',
      controller_images: controllerImages,
    });
    const { readiness } = await serverStatus({ run: cluster(true) });
    expect(readiness).toStrictEqual({
      admin_created: { ready: true, next: null },
      trials_enabled: { ready: true, reason: null, next: null },
      node_image: { image: 'ready', apparmor: 'ready', next: null },
      claude_plan: { connected: true, next: null },
    });
  });

  test('reports AppArmor n-a when the nodes cannot enforce it', async () => {
    await seedState({
      trial_apparmor: 'local-unavailable',
      controller_id: '11111111-1111-4111-8111-111111111111',
      controller_images: controllerImages,
    });
    const { readiness } = await serverStatus({ run: running });
    expect(readiness?.node_image).toStrictEqual({ image: 'ready', apparmor: 'n-a', next: null });
  });
});
