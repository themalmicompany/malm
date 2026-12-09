import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { claudePlanContainerTokenPath } from '../claude-plan/connection.ts';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { serverStatus } from './operations.ts';
import { controllerImages, runningServer, seedState } from './model-gateway.fixture.ts';

const gone = () =>
  Promise.resolve({ code: 1, stdout: '', stderr: 'Error: No such container: k3d-malm-server-0' });
const running = (argv: string[]) =>
  Promise.resolve({ code: 0, stdout: '', stderr: '', ...runningServer(argv) });
const planArgv = ['malm', 'plan', 'connect', 'claude', '--container-token', '--profile', 'default'];
const connectPlan = async () => {
  const path = claudePlanContainerTokenPath('default');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'token');
};
const adminIdentity = { email: 'a@example.com', name: 'Ada', org: 'Acme' };
const up = ['malm', 'server', 'up'];
const addProvider = ['malm', 'ai-providers', 'add', '<provider>'];

describe('server status readiness', () => {
  beforeEach(async () => {
    vi.stubEnv('MALM_HOME', await mkdtemp(join(tmpdir(), 'malm-status-')));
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
    await connectPlan();
    await seedState({
      admin: adminIdentity,
      trial_apparmor: 'required',
      controller_id: '11111111-1111-4111-8111-111111111111',
      controller_images: controllerImages,
    });
    const { readiness } = await serverStatus({ run: running });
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
