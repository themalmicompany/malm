import { expect, test, vi } from 'vitest';
import { executionControllerConfigSchema } from './config.schema.ts';
import {
  controllerChildEnvironment,
  controllerChildKubeconfig,
  controllerInClusterTokenPath,
  controllerKubectl,
  controllerKubectlArgs,
  controllerKubernetesKubeconfig,
  kubernetesControl,
} from './control.ts';
import {
  assertControllerKubernetesAccess,
  writeControllerChildKubeconfig,
} from './control-access.ts';
import {
  production,
  rehearsal,
  localInstall,
  clusterEnv,
  hostConfig,
  createSandbox,
  podConfig,
} from './control.fixture.ts';

type ExecFileCallback = (error: unknown, stdout: string, stderr: string) => void;
const childProcess = vi.hoisted(() => ({
  execFile:
    vi.fn<
      (
        ...call: [
          file: string,
          args: string[],
          options: { env?: NodeJS.ProcessEnv },
          callback: ExecFileCallback,
        ]
      ) => { stdin: { on: () => void; end: () => void } }
    >(),
  spawn: vi.fn(),
}));
vi.mock('node:child_process', () => childProcess);

const recordExecFile = (stdout = '{}') => {
  childProcess.execFile.mockReset();
  childProcess.execFile.mockImplementation((...call) => {
    call[3](null, stdout, '');
    return { stdin: { on: () => undefined, end: () => undefined } };
  });
};

test('host mode keeps its kubeconfig files and kubectl argument', async () => {
  expect(controllerKubectlArgs(hostConfig)).toStrictEqual(['--kubeconfig', '/private/kubeconfig']);
  expect(controllerKubernetesKubeconfig(hostConfig)).toBe('/private/kubeconfig');
  expect(controllerChildKubeconfig(hostConfig)).toBe('/private/child-kubeconfig');
  await expect(writeControllerChildKubeconfig(hostConfig)).resolves.toBe(
    '/private/child-kubeconfig',
  );
  await expect(assertControllerKubernetesAccess(hostConfig, { env: {} })).resolves.toBeUndefined();
});

test('pod mode omits the kubeconfig argument and addresses the API in cluster', async () => {
  const sandbox = await createSandbox();
  const config = podConfig(sandbox);
  expect(controllerKubectlArgs(config)).toStrictEqual([]);
  expect(controllerKubernetesKubeconfig(config)).toBe(controllerInClusterTokenPath);
});

test('host children keep the exact origin/main environment', () => {
  expect(controllerChildEnvironment(hostConfig, clusterEnv)).toStrictEqual({
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/root',
  });
});

test('pod children receive the cluster endpoints', async () => {
  const config = podConfig(await createSandbox());
  expect(controllerChildEnvironment(config, clusterEnv)).toStrictEqual({
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/root',
    KUBERNETES_SERVICE_HOST: '10.0.0.1',
    KUBERNETES_SERVICE_PORT: '443',
  });
});

test('pod children omit endpoints that are not set', async () => {
  const config = podConfig(await createSandbox());
  expect(controllerChildEnvironment(config, {})).toStrictEqual({
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/root',
  });
});

test('host mode passes origin/main kubectl and Python argv and env', async () => {
  recordExecFile();
  const computeRequest = {
    protocol: 'controller_compute_v1' as const,
    operation: 'stop' as const,
    kubeconfig: '/private/kubeconfig',
    identity: {
      namespace: 'malm-trials',
      name: 'runtime-' + 'a'.repeat(32),
      uid: '70000000-0000-4000-8000-000000000001',
      disk_uid: '70000000-0000-4000-8000-000000000002',
      volume_uid: '70000000-0000-4000-8000-000000000003',
      volume_name: 'pvc-fixture',
      node_name: 'node-fixture',
      node_uid: '70000000-0000-4000-8000-000000000004',
    },
  };
  await controllerKubectl(hostConfig, ['-n', 'malm-trials', 'get', 'pods']);
  await kubernetesControl(hostConfig, computeRequest);
  expect(childProcess.execFile.mock.calls.map((call) => call.slice(0, 3))).toStrictEqual([
    [
      '/usr/local/bin/kubectl',
      ['--kubeconfig', '/private/kubeconfig', '-n', 'malm-trials', 'get', 'pods'],
      {
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' },
        timeout: 30000,
        maxBuffer: 1024 ** 2,
      },
    ],
    [
      '/usr/bin/python3',
      ['/opt/malm/evals/dist/eval-runtime/execution/kubernetes/kubernetes-control.py'],
      {
        env: {
          PATH: '/usr/local/bin:/usr/bin:/bin',
          HOME: '/root',
          PYTHONDONTWRITEBYTECODE: '1',
        },
        maxBuffer: 1024 ** 2,
        timeout: 120000,
      },
    ],
  ]);
});

test.each([
  ['production', production, undefined],
  ['rehearsal', rehearsal, undefined],
  ['local', localInstall, '1'],
])(
  '%s controller passes its trusted local Harbor scheduling setting',
  async (_, mode, expected) => {
    recordExecFile();
    const config = executionControllerConfigSchema.parse(mode);
    const id = '70000000-0000-4000-8000-000000000001';
    await kubernetesControl(config, {
      protocol: 'controller_kubernetes_v1',
      operation: 'plan',
      directory: '/private/control',
      context_id: id,
      intent_id: id,
      environment: {
        kubeconfig: controllerKubernetesKubeconfig(config),
        namespace: 'malm-trials',
        image: 'registry.example/malm@sha256:' + 'a'.repeat(64),
        apparmor: 'required',
      },
      scope: {
        org_id: id,
        execution_id: id,
        trial_id: 'scenario-0-coding-agent-0-repeat-0',
        request_id: id,
        controller_id: id,
        controller_epoch: 1,
        attempt: 1,
      },
    });
    expect(childProcess.execFile.mock.calls[0]?.[2].env?.['CONTROLLER_LOCAL_INSTALL']).toBe(
      expected,
    );
  },
);
