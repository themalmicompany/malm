import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { helmReleaseList, runningServer, seedState } from './model-gateway.fixture.ts';
import { serverStatus } from './status.ts';
import { serverStatusView } from './status-output.ts';
import { serverKubeconfigPath } from './state.ts';

const loadedProfiles =
  'malm-kubernetes-trial-v1 (enforce)\ncri-containerd.apparmor.d (enforce)\nmalm-buildkit-userns-v1 (unconfined)\n';

/** A Docker host reporting `enabled` for its AppArmor kernel switch, with `profiles` loaded. */
const host =
  (profiles: string, enabled = 'Y\n') =>
  (argv: string[]) => {
    const ok = (stdout: string) => Promise.resolve({ code: 0, stdout, stderr: '' });
    const kubectl = argv.join(' ');
    if (argv.at(-1) === '/sys/module/apparmor/parameters/enabled') {
      return ok(enabled);
    }
    if (argv.at(-1) === '/sys/kernel/security/apparmor/profiles') {
      return ok(profiles);
    }
    if (kubectl.includes(' list')) {
      return ok(helmReleaseList('deployed').stdout);
    }
    if (kubectl.includes('get pods') || kubectl.includes('get nodes')) {
      return ok(JSON.stringify({ items: [] }));
    }
    return ok(runningServer(argv).stdout ?? '');
  };

const controllerId = '11111111-1111-4111-8111-111111111111';

const missing =
  'AppArmor profiles are not loaded on the Docker host, which a Docker VM or host restart causes, so trials and preparation will fail to start. Run malm server up to reload them.';

describe('server status AppArmor profiles', () => {
  beforeEach(async () => {
    vi.stubEnv('MALM_HOME', await mkdtemp(join(tmpdir(), 'malm-apparmor-')));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const status = async (state: Record<string, unknown>, profiles: string, enabled?: string) => {
    await seedState({ controller_id: controllerId, ...state });
    await writeFile(serverKubeconfigPath(), 'apiVersion: v1\n', { mode: 0o600 });
    return serverStatus({ run: host(profiles, enabled), probe: () => Promise.resolve(200) });
  };

  test('warns to run malm server up when a host that recorded AppArmor lost its profiles', async () => {
    const result = await status({ trial_apparmor: 'required' }, '');
    expect(result.warnings).toStrictEqual([missing]);
    expect(serverStatusView(result).next).toBe(missing);
  });

  test('also warns when the restarted host came back with AppArmor turned off', async () => {
    const result = await status({ trial_apparmor: 'required' }, '', 'N\n');
    expect(result.warnings).toStrictEqual([missing]);
  });

  test('stays silent while the profiles are loaded', async () => {
    expect(await status({ trial_apparmor: 'required' }, loadedProfiles)).not.toHaveProperty(
      'warnings',
    );
  });

  test('stays silent for a host that runs trials without AppArmor by choice', async () => {
    const result = await status(
      {
        trial_apparmor: 'local-unavailable',
        trial_apparmor_warning: 'Trials run without AppArmor.',
      },
      '',
    );
    expect(result.warnings).toStrictEqual(['Trials run without AppArmor.']);
  });
});
