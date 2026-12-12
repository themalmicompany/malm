import { describe, expect, test } from 'vitest';
import { serverLogs, serverStatus } from '../../apps/cli/src/server/operations.ts';
import { serverStatusResultSchema } from '../../apps/cli/src/server/status.ts';
import { helmImage, kubectlEntrypoint } from '../../apps/cli/src/server/images.ts';

import {
  useServerEnvironment,
  runner,
  inspectContainer,
  defaultRespond,
  runningServer,
  kubectlGets,
  seedState,
  seedKubeconfig,
  kubectlBase,
  logsKubectlBase,
  helmBase,
} from './server.fixture.ts';

useServerEnvironment();

describe('server status', () => {
  const podJson = (
    pods: Array<{ name: string; total: number; ready: number; phase: string; restarts?: number[] }>,
  ) =>
    JSON.stringify({
      items: pods.map((pod) => ({
        metadata: { name: pod.name },
        spec: { containers: Array.from({ length: pod.total }, () => ({})) },
        status: {
          phase: pod.phase,
          containerStatuses: Array.from({ length: pod.total }, (_, index) => ({
            ready: index < pod.ready,
            restartCount: pod.restarts?.[index] ?? 0,
          })),
        },
      })),
    });

  // A server with no provider: nothing served, reviews off.
  const noProviders = {
    providers: ['anthropic', 'openai', 'deepseek', 'claude-plan', 'chatgpt-plan'].map(
      (provider) => ({
        provider,
        state: 'not_configured',
        models: [],
      }),
    ),
    review_models: [],
  };

  const releaseList = JSON.stringify([
    {
      name: 'malm',
      namespace: 'malm',
      revision: '2',
      status: 'deployed',
      chart: 'malm-0.1.0',
      app_version: '0.1.0',
    },
  ]);

  const statusRespond =
    (pods: string) =>
    (argv: string[]): { code?: number; stdout?: string; stderr?: string } => {
      if (argv.includes(helmImage) && argv.includes('list')) {
        return { stdout: releaseList };
      }
      if (['malm-claude-plan', 'malm-chatgpt-plan'].some((name) => argv.includes(name))) {
        return { stdout: '' };
      }
      const reads: Record<string, string> = { pods, nodes: JSON.stringify({ items: [] }) };
      const read =
        argv.includes(kubectlEntrypoint) && argv.includes('get')
          ? reads[argv.at(-3) ?? '']
          : undefined;
      if (read !== undefined) {
        return { stdout: read };
      }
      return runningServer(argv);
    };

  test('reports the state, cluster, release, pods and reachable API', async () => {
    await seedState();
    await seedKubeconfig();
    const { calls, run } = runner(
      statusRespond(
        podJson([
          { name: 'malm-postgresql-0', total: 1, ready: 1, phase: 'Running' },
          { name: 'malm-api-abc', total: 2, ready: 1, phase: 'Running', restarts: [3, 0] },
        ]),
      ),
    );
    const result = await serverStatus({ run, probe: () => Promise.resolve(404) });

    expect(calls).toStrictEqual([
      inspectContainer('k3d-malm-server-0'),
      inspectContainer('k3d-malm-server-0', '{{index .Config.Labels "malm.io/owner"}}'),
      [...helmBase(), 'list', '--namespace', 'malm', '--output', 'json', '--all'],
      [...kubectlBase(), 'get', 'pods', '--output', 'json'],
      [...kubectlBase(), 'get', 'nodes', '--output', 'json'],
      [
        ...kubectlBase(),
        'get',
        'secret',
        'malm-claude-plan',
        '--ignore-not-found',
        '--output',
        'name',
      ],
      [
        ...kubectlBase(),
        'get',
        'configmap',
        'malm-chatgpt-plan',
        '--ignore-not-found',
        '--output',
        'jsonpath={.data.models}',
      ],
    ]);
    expect(serverStatusResultSchema.parse(result)).toStrictEqual(result);
    expect(result).toStrictEqual({
      runtime: 'k3d',
      state: {
        exists: true,
        phase: 'complete',
        port: 3100,
        origin: 'http://127.0.0.1:3100',
        profile: 'local',
      },
      cluster: { exists: true, owned: true, running: true },
      release: { name: 'malm', status: 'deployed', revision: 2 },
      pods: [
        { name: 'malm-api-abc', ready: '1/2', phase: 'Running', restarts: 3 },
        { name: 'malm-postgresql-0', ready: '1/1', phase: 'Running', restarts: 0 },
      ],
      api: { origin: 'http://127.0.0.1:3100', reachable: true },
      readiness: {
        admin_created: { ready: true, next: null },
        trials_enabled: {
          ready: false,
          reason: 'AI_PROVIDER_MISSING',
          next: ['malm', 'ai-providers', 'add', '<provider>'],
        },
        node_image: { image: 'not-ready', apparmor: 'not-ready', next: ['malm', 'server', 'up'] },
        claude_plan: { connected: false, next: ['malm', 'ai-providers', 'add', 'claude-plan'] },
      },
      ai_providers: noProviders,
    });
  });

  test('a missing server is a clear not-running result without tool calls', async () => {
    const { calls, run } = runner(defaultRespond);
    const result = await serverStatus({ run, probe: () => Promise.resolve(200) });
    expect(result).toStrictEqual({
      runtime: null,
      state: { exists: false },
      cluster: { exists: false, owned: false, running: false },
      release: null,
      pods: [],
      api: { origin: null, reachable: false },
      readiness: null,
      ai_providers: null,
    });
    expect(calls).toStrictEqual([inspectContainer('k3d-malm-server-0')]);
  });

  test('a missing server is still reported when Docker is unavailable', async () => {
    const run = () => Promise.reject(new Error('spawn docker ENOENT'));
    expect(await serverStatus({ run })).toStrictEqual({
      runtime: null,
      state: { exists: false },
      cluster: { exists: false, owned: false, running: false },
      release: null,
      pods: [],
      api: { origin: null, reachable: false },
      readiness: null,
      ai_providers: null,
    });
  });

  test('an unreachable API keeps the snapshot with the stable code', async () => {
    await seedState();
    await seedKubeconfig();
    const { run } = runner(statusRespond(podJson([])));
    const result = await serverStatus({
      run,
      probe: () => Promise.reject(new Error('connect ECONNREFUSED')),
    });
    expect(result).toStrictEqual({
      runtime: 'k3d',
      state: {
        exists: true,
        phase: 'complete',
        port: 3100,
        origin: 'http://127.0.0.1:3100',
        profile: 'local',
      },
      cluster: { exists: true, owned: true, running: true },
      release: { name: 'malm', status: 'deployed', revision: 2 },
      pods: [],
      api: {
        origin: 'http://127.0.0.1:3100',
        reachable: false,
        error: 'API_UNREACHABLE',
      },
      readiness: {
        admin_created: { ready: true, next: null },
        trials_enabled: {
          ready: false,
          reason: 'AI_PROVIDER_MISSING',
          next: ['malm', 'ai-providers', 'add', '<provider>'],
        },
        node_image: { image: 'not-ready', apparmor: 'not-ready', next: ['malm', 'server', 'up'] },
        claude_plan: { connected: false, next: ['malm', 'ai-providers', 'add', 'claude-plan'] },
      },
      ai_providers: noProviders,
    });
    expect(serverStatusResultSchema.parse(result)).toStrictEqual(result);
  });

  test('shows an in-progress record as in progress', async () => {
    await seedState({ status: 'in_progress' });
    await seedKubeconfig();
    const { run } = runner(statusRespond(podJson([])));
    const result = await serverStatus({ run, probe: () => Promise.resolve(200) });
    expect(result.state).toStrictEqual({
      exists: true,
      phase: 'in_progress',
      port: 3100,
      origin: 'http://127.0.0.1:3100',
      profile: 'local',
    });
  });

  test('reports a pending release as it is', async () => {
    await seedState();
    await seedKubeconfig();
    const pending = JSON.stringify([
      { name: 'malm', namespace: 'malm', revision: '4', status: 'pending-upgrade' },
    ]);
    const { run } = runner((argv) => {
      if (argv.includes(helmImage) && argv.includes('list')) {
        return { stdout: pending };
      }
      if (argv.includes('malm-chatgpt-plan')) {
        return { stdout: '' };
      }
      if (argv.includes(kubectlEntrypoint) && argv.includes('get')) {
        return { stdout: argv.includes('nodes') ? JSON.stringify({ items: [] }) : podJson([]) };
      }
      return runningServer(argv);
    });
    const result = await serverStatus({ run, probe: () => Promise.resolve(200) });
    expect(result.release).toStrictEqual({
      name: 'malm',
      status: 'pending-upgrade',
      revision: 4,
    });
  });
});

describe('server logs', () => {
  const id = 'a'.repeat(32);
  const controllerDeployment = (namespace = 'malm-trials', rehearsal = false) =>
    JSON.stringify({
      spec: {
        template: {
          spec: {
            containers: [
              {
                env: [
                  { name: 'CONTROLLER_NAMESPACE', value: namespace },
                  { name: 'CONTROLLER_REHEARSAL', value: rehearsal ? '1' : '0' },
                ],
              },
            ],
          },
        },
      },
    });

  const streamRecorder = () => {
    const calls: string[][] = [];
    return {
      calls,
      stream: (argv: string[]) => {
        calls.push(argv);
        return Promise.resolve(0);
      },
    };
  };

  test('streams api deployment logs with the default tail', async () => {
    const streamed = streamRecorder();
    await serverLogs('api', {}, { stream: streamed.stream });
    expect(streamed.calls).toStrictEqual([
      [...logsKubectlBase(), 'logs', 'deploy/malm-api', '--tail', '200'],
    ]);
  });

  test('checks the controller Deployment, then passes a custom tail and follow', async () => {
    const { calls, run } = runner((argv) =>
      kubectlGets(argv, 'deployment') ? { stdout: controllerDeployment() } : {},
    );
    const streamed = streamRecorder();
    await serverLogs(
      'controller',
      { tail: '50', follow: true },
      {
        run,
        stream: streamed.stream,
      },
    );
    expect(calls).toStrictEqual([
      [...kubectlBase(), 'get', 'deployment', 'malm-controller', '--output', 'json'],
    ]);
    expect(streamed.calls).toStrictEqual([
      [...logsKubectlBase(), 'logs', 'deploy/malm-controller', '--tail', '50', '--follow'],
    ]);
  });

  test('reports a controller that is not enabled for controller logs', async () => {
    const { run } = runner(() => ({
      code: 1,
      stderr: 'Error from server (NotFound): deployments.apps "malm-controller" not found',
    }));
    const streamed = streamRecorder();
    await expect(
      serverLogs('controller', {}, { run, stream: streamed.stream }),
    ).rejects.toMatchObject({ code: 'CONTROLLER_NOT_ENABLED' });
    expect(streamed.calls).toStrictEqual([]);
  });

  test('refuses a trial id that is not a runtime or child id before any call', async () => {
    const { calls, run } = runner();
    const streamed = streamRecorder();
    await expect(
      serverLogs('trial', { id: 'x; rm -rf /' }, { run, stream: streamed.stream }),
    ).rejects.toMatchObject({ code: 'TRIAL_ID_INVALID' });
    expect(calls).toStrictEqual([]);
    expect(streamed.calls).toStrictEqual([]);
  });

  test('reports a controller that is not enabled', async () => {
    const { calls, run } = runner(() => ({
      code: 1,
      stderr: 'Error from server (NotFound): deployments.apps "malm-controller" not found',
    }));
    const streamed = streamRecorder();
    await expect(
      serverLogs('trial', { id }, { run, stream: streamed.stream }),
    ).rejects.toMatchObject({ code: 'CONTROLLER_NOT_ENABLED' });
    expect(calls).toStrictEqual([
      [...kubectlBase(), 'get', 'deployment', 'malm-controller', '--output', 'json'],
    ]);
  });

  test('prints the runtime pod status and events, then its logs and the artifact note', async () => {
    const pod = `runtime-${id}`;
    const statusLine = `${pod}   Running\n`;
    const eventLine = '0s Normal Started pod/example\n';
    const { calls, run } = runner((argv) => {
      if (kubectlGets(argv, 'deployment')) {
        return { stdout: controllerDeployment() };
      }
      if (kubectlGets(argv, 'pods')) {
        return { stdout: JSON.stringify({ items: [{ metadata: { name: pod } }] }) };
      }
      if (kubectlGets(argv, 'pod')) {
        return { stdout: statusLine };
      }
      if (kubectlGets(argv, 'events')) {
        return { stdout: eventLine };
      }
      return {};
    });
    const streamed = streamRecorder();
    const written: string[] = [];
    await serverLogs(
      'trial',
      { id },
      {
        run,
        stream: streamed.stream,
        write: (text) => written.push(text),
      },
    );
    expect(calls).toStrictEqual([
      [...kubectlBase(), 'get', 'deployment', 'malm-controller', '--output', 'json'],
      [
        ...kubectlBase('malm-trials'),
        'get',
        'pods',
        '--selector',
        `malm.io/runtime-name=${pod}`,
        '--output',
        'json',
      ],
      [...kubectlBase('malm-trials'), 'get', 'pod', pod],
      [
        ...kubectlBase('malm-trials'),
        'get',
        'events',
        '--field-selector',
        `involvedObject.name=${pod}`,
      ],
    ]);
    expect(written).toStrictEqual([
      statusLine,
      eventLine,
      'Trial command output is in the evaluation artifacts; container logs show only the pod wrapper.\n',
    ]);
    expect(streamed.calls).toStrictEqual([
      [...logsKubectlBase('malm-trials'), 'logs', pod, '--tail', '200'],
    ]);
  });

  test('accepts a child pod id and looks it up exactly', async () => {
    const pod = `child-${'b'.repeat(32)}`;
    const { calls, run } = runner((argv) => {
      if (kubectlGets(argv, 'deployment')) {
        return { stdout: controllerDeployment() };
      }
      if (kubectlGets(argv, 'pods')) {
        return { stdout: JSON.stringify({ items: [{ metadata: { name: pod } }] }) };
      }
      return {};
    });
    const streamed = streamRecorder();
    await serverLogs(
      'trial',
      { id: pod },
      {
        run,
        stream: streamed.stream,
        write: () => undefined,
      },
    );
    expect(calls.slice(2)).toStrictEqual([
      [...kubectlBase('malm-trials'), 'get', 'pod', pod],
      [
        ...kubectlBase('malm-trials'),
        'get',
        'events',
        '--field-selector',
        `involvedObject.name=${pod}`,
      ],
    ]);
    expect(streamed.calls).toStrictEqual([
      [...logsKubectlBase('malm-trials'), 'logs', pod, '--tail', '200'],
    ]);
  });

  test('reports a missing trial pod with a next step', async () => {
    const { run } = runner((argv) => {
      if (kubectlGets(argv, 'deployment')) {
        return { stdout: controllerDeployment() };
      }
      if (kubectlGets(argv, 'pods')) {
        return { stdout: JSON.stringify({ items: [] }) };
      }
      return {};
    });
    const streamed = streamRecorder();
    await expect(
      serverLogs('trial', { id }, { run, stream: streamed.stream }),
    ).rejects.toMatchObject({ code: 'TRIAL_POD_NOT_FOUND' });
    expect(streamed.calls).toStrictEqual([]);
  });
});
