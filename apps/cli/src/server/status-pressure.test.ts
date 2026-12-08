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

const df =
  'Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 100000000 98000000 2097152 98% /\n';

const respond =
  (nodeList: string, dfOutput: string | null = df) =>
  (argv: string[]) => {
    const result = { code: 0, stdout: '', stderr: '' };
    if (argv.includes('df')) {
      return Promise.resolve(
        dfOutput === null ? { ...result, code: 1 } : { ...result, stdout: dfOutput },
      );
    }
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

  test('DiskPressure names the free Docker disk and the safe commands to free it', async () => {
    const status = await serverStatus({
      run: respond(nodes([['DiskPressure', 'True']])),
      probe: () => Promise.resolve(200),
    });
    const warning =
      'Node k3d-malm-server-0 reports DiskPressure, so Kubernetes may evict Malm pods. Free Docker disk: 2.0 GiB. ' +
      'Free space with docker image prune and docker builder prune (neither deletes Malm data), then run malm server up to restore any evicted pod.';
    expect(status.warnings).toStrictEqual([warning]);
    expect(serverStatusView(status)).toStrictEqual({
      title: 'Local Malm server is running',
      tone: 'warning',
      next: warning,
      fields: serverStatusView(status).fields,
    });
  });

  test('DiskPressure still warns, without the number, when free disk cannot be read', async () => {
    const status = await serverStatus({
      run: respond(nodes([['DiskPressure', 'True']]), null),
      probe: () => Promise.resolve(200),
    });
    expect(status.warnings).toStrictEqual([
      'Node k3d-malm-server-0 reports DiskPressure, so Kubernetes may evict Malm pods. ' +
        'Free space with docker image prune and docker builder prune (neither deletes Malm data), then run malm server up to restore any evicted pod.',
    ]);
  });

  test('DiskPressure still warns when docker cannot be started for df', async () => {
    const run = respond(nodes([['DiskPressure', 'True']]));
    const status = await serverStatus({
      run: (argv) =>
        argv.includes('df') ? Promise.reject(new Error('spawn docker ENOENT')) : run(argv),
      probe: () => Promise.resolve(200),
    });
    expect(status.warnings?.[0]).not.toContain('Free Docker disk');
    expect(status.warnings).toHaveLength(1);
  });

  test('MemoryPressure warns without disk advice', async () => {
    const status = await serverStatus({
      run: respond(nodes([['MemoryPressure', 'True']])),
      probe: () => Promise.resolve(200),
    });
    expect(status.warnings).toStrictEqual([
      'Node k3d-malm-server-0 reports MemoryPressure, so Kubernetes may evict Malm pods. Free memory on the Docker host, then run malm server up to restore any evicted pod.',
    ]);
  });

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
