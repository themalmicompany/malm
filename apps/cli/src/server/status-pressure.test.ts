import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { helmReleaseList, runningServer, seedState } from './model-gateway.fixture.ts';
import { serverStatus } from './status.ts';
import { serverStatusView } from './status-output.ts';
import { serverKubeconfigPath } from './state.ts';

const nodes = (conditions: Array<[string, string]>) =>
  JSON.stringify({
    items: [
      {
        metadata: { name: 'k3d-malm-server-0' },
        status: { conditions: conditions.map(([type, status]) => ({ type, status })) },
      },
    ],
  });

const respond = (nodeList: string) => (argv: string[]) => {
  const result = { code: 0, stdout: '', stderr: '' };
  if (argv.includes('list')) {
    return Promise.resolve({ ...result, ...helmReleaseList('deployed') });
  }
  if (argv.includes('get') && argv.includes('pods')) {
    return Promise.resolve({ ...result, stdout: JSON.stringify({ items: [] }) });
  }
  if (argv.includes('get') && argv.includes('nodes')) {
    return Promise.resolve({ ...result, stdout: nodeList });
  }
  return Promise.resolve({ ...result, ...runningServer(argv) });
};

describe('server status node pressure', () => {
  beforeEach(async () => {
    vi.stubEnv('MALM_HOME', await mkdtemp(join(tmpdir(), 'malm-pressure-')));
    await seedState({});
    await writeFile(serverKubeconfigPath(), 'apiVersion: v1\n', { mode: 0o600 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each(['DiskPressure', 'MemoryPressure'])(
    'warns in the JSON and the human output on %s',
    async (condition) => {
      const status = await serverStatus({
        run: respond(nodes([[condition, 'True']])),
        probe: () => Promise.resolve(200),
      });
      const warning = `Node k3d-malm-server-0 reports ${condition}, so Kubernetes may evict Malm pods. Free disk or memory on the Docker host, then run malm server up to restore any evicted pod.`;
      expect(status.warnings).toStrictEqual([warning]);
      expect(serverStatusView(status)).toMatchObject({ tone: 'warning', next: warning });
    },
  );

  test('stays silent when no pressure condition is true', async () => {
    const status = await serverStatus({
      run: respond(
        nodes([
          ['DiskPressure', 'False'],
          ['Ready', 'True'],
        ]),
      ),
      probe: () => Promise.resolve(200),
    });
    expect(status).not.toHaveProperty('warnings');
  });

  test('still shows the warning when the API does not answer', async () => {
    const status = await serverStatus({
      run: respond(nodes([['DiskPressure', 'True']])),
      probe: () => Promise.reject(new Error('refused')),
    });
    expect(serverStatusView(status).next).toContain('DiskPressure');
  });

  test('shows the warning when the cluster runs but the release is missing', async () => {
    const status = await serverStatus({
      run: (argv) =>
        argv.includes('list')
          ? Promise.resolve({ code: 0, stdout: '[]', stderr: '' })
          : respond(nodes([['DiskPressure', 'True']]))(argv),
      probe: () => Promise.resolve(200),
    });
    expect(serverStatusView(status).next).toContain('DiskPressure');
  });
});
