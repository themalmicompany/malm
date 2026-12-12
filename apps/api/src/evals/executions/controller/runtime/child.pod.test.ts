import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { beforeEach, expect, test, vi, type Mock } from 'vitest';
import { randomUUID } from 'node:crypto';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { runBoundedChild } from './child.ts';
import { ChildPodError } from './child-pod.ts';

const host = vi.hoisted(
  (): {
    order: string[];
    spawn: Mock<(command: string, args: string[], options: object) => unknown>;
    prepare: Mock<(...args: unknown[]) => Promise<unknown>>;
    preparePreparation: Mock<(...args: unknown[]) => Promise<unknown>>;
    assertUid: Mock<(...args: unknown[]) => Promise<unknown>>;
    stop: Mock<(...args: unknown[]) => Promise<unknown>>;
    release: Mock<(...args: unknown[]) => Promise<unknown>>;
    stage: Mock<(...args: unknown[]) => Promise<void>>;
    export: Mock<(...args: unknown[]) => Promise<unknown>>;
    exportAnalysis: Mock<(...args: unknown[]) => Promise<unknown>>;
    Retain: new (message?: string) => Error;
  } => ({
    order: [],
    spawn: vi.fn(),
    prepare: vi.fn(),
    preparePreparation: vi.fn(),
    assertUid: vi.fn(),
    stop: vi.fn(),
    release: vi.fn(),
    stage: vi.fn(),
    export: vi.fn(),
    exportAnalysis: vi.fn(),
    Retain: class ChildRetainError extends Error {},
  }),
);

vi.mock('node:child_process', () => ({ spawn: host.spawn, execFile: vi.fn() }));
vi.mock('./child-pod.ts', () => ({
  prepareChildPod: host.prepare,
  preparePreparationPod: host.preparePreparation,
  assertPreparationPodUid: host.assertUid,
  preparationPodNamespace: (config: { CONTROLLER_PREPARATION_NAMESPACE?: string }) => {
    if (!config.CONTROLLER_PREPARATION_NAMESPACE) {
      throw Object.assign(
        new Error('Pod preparation requires the chart-rendered preparation namespace.'),
        { code: 'PREPARATION_POD_NAMESPACE_UNCONFIGURED' },
      );
    }
    return config.CONTROLLER_PREPARATION_NAMESPACE;
  },
  stopChildPod: host.stop,
  releaseChildPod: host.release,
  ChildPodError: class ChildPodError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
      this.name = 'ChildPodError';
    }
  },
}));
vi.mock('../state.ts', () => ({ saveControllerFact: vi.fn(() => Promise.resolve()) }));
vi.mock('./child-staging.ts', () => ({
  ChildRetainError: host.Retain,
  stageChildInputs: host.stage,
  exportChildOutputs: host.export,
  exportAnalysisOutputs: host.exportAnalysis,
}));

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn();
}

const artifact = 'a'.repeat(64);
const image = 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64);
const unit = 'malm-report-' + 'c'.repeat(32);
const directory = '/var/lib/malm-controller/reports/' + 'c'.repeat(32) + '/runtime';
const podHandle = {
  unit,
  entry: 'controller-report.js' as const,
  namespace: 'malm-rehearsal',
  name: 'child-' + 'd'.repeat(32),
  uid: randomUUID(),
  node_name: 'node-a',
  node_uid: randomUUID(),
  policy_uid: randomUUID(),
  pod_pids_limit: 192 as const,
  intent_id: randomUUID(),
  journal: join('/var/lib/malm-controller', 'children', unit),
  directory,
};
const base = {
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: artifact,
  CONTROLLER_COMPUTE_IMAGE: image,
  CONTROLLER_PREPARATION_NAMESPACE: 'malm-preparation',
  CONTROLLER_PREPARATION_COORDINATOR: 'malm-preparation-coordinator',
  CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_CHILD_HOME: '/private/home',
  CONTROLLER_REHEARSAL: '1',
  CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
  CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
  CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
};
const config = executionControllerConfigSchema.parse(base);
const preparationUnit = 'malm-preparation-' + 'a'.repeat(32);
const preparationHandle = {
  ...podHandle,
  unit: preparationUnit,
  entry: 'controller-prepare.js' as const,
  namespace: 'malm-preparation',
  name: 'preparation-' + 'e'.repeat(32),
  pod_pids_limit: 128 as const,
};
const preparationInvocation = {
  operation: 'prepare',
  request: {
    directory,
    resources: {
      concurrency: 1,
      cpu_millis: 1750,
      memory_mib: 1536,
      disk_mib: 8192,
      pids: 128,
      timeout_seconds: 900,
    },
  },
};
let child: FakeChild;

beforeEach(() => {
  vi.clearAllMocks();
  host.order = [];
  child = new FakeChild();
  host.spawn.mockImplementation(() => {
    host.order.push('spawn');
    return child;
  });
  host.prepare.mockImplementation(() => {
    host.order.push('prepare');
    return Promise.resolve(podHandle);
  });
  host.preparePreparation.mockImplementation(() => {
    host.order.push('prepare');
    return Promise.resolve(podHandle);
  });
  host.assertUid.mockImplementation(() => {
    host.order.push('uid');
    return Promise.resolve({});
  });
  host.stage.mockImplementation(() => {
    host.order.push('stage');
    return Promise.resolve();
  });
  host.export.mockImplementation(() => {
    host.order.push('export');
    return Promise.resolve([]);
  });
  host.exportAnalysis.mockImplementation(() => {
    host.order.push('export');
    return Promise.resolve([]);
  });
  host.stop.mockImplementation(() => {
    host.order.push('stop');
    return Promise.resolve({});
  });
  host.release.mockImplementation(() => {
    host.order.push('release');
    return Promise.resolve({});
  });
});

const input = {
  unit,
  directory,
  entry: 'controller-report.js' as const,
  diskMiB: 128,
  invocation: { directory },
};

test('a refused configz never spawns the entry', async () => {
  host.prepare.mockRejectedValue(new Error('Child pods require pod-max-pids=192'));

  await expect(runBoundedChild(config, input, new AbortController().signal)).rejects.toThrow(
    'pod-max-pids=192',
  );
  expect(host.spawn).not.toHaveBeenCalled();
});

test('a different greeting is rejected and the pod is released by UID', async () => {
  const promise = runBoundedChild(config, input, new AbortController().signal);
  await vi.waitFor(() => {
    expect(host.spawn).toHaveBeenCalled();
  });
  child.stdout.write('ready other ' + artifact + '\n');
  child.stdout.end();
  child.emit('close', 1);

  await expect(promise).rejects.toThrow('incomplete controller frame');
  expect(child.kill).toHaveBeenCalled();
  expect(host.release).toHaveBeenCalledWith(config, podHandle);
  expect(host.stop).not.toHaveBeenCalled();
});

test('a preparation exec is refused and never attempted when its UID changed', async () => {
  host.preparePreparation.mockResolvedValue(preparationHandle);
  host.assertUid.mockRejectedValue(
    new ChildPodError('PREPARATION_POD_UID_CHANGED', 'Preparation coordinator pod UID changed.'),
  );

  await expect(
    runBoundedChild(
      config,
      {
        unit: preparationUnit,
        directory,
        entry: 'controller-prepare.js',
        diskMiB: 8192,
        invocation: preparationInvocation,
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_UID_CHANGED' });

  expect(host.spawn).not.toHaveBeenCalled();
  expect(host.stage).not.toHaveBeenCalled();
  expect(host.release).not.toHaveBeenCalled();
});

test('a preparation pod is refused when the chart did not configure its namespace', async () => {
  const unconfigured = executionControllerConfigSchema.parse({
    ...base,
    CONTROLLER_PREPARATION_NAMESPACE: undefined,
  });

  await expect(
    runBoundedChild(
      unconfigured,
      {
        unit: preparationUnit,
        directory,
        entry: 'controller-prepare.js',
        diskMiB: 8192,
        invocation: preparationInvocation,
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_NAMESPACE_UNCONFIGURED' });

  expect(host.preparePreparation).not.toHaveBeenCalled();
  expect(host.spawn).not.toHaveBeenCalled();
});

test('the runtime child and its capture run only inside their compute placement', async () => {
  for (const entry of ['kubernetes.js', 'trial-capture.js'] as const) {
    await expect(
      runBoundedChild(
        config,
        { unit, directory, entry, diskMiB: 128, invocation: { directory } },
        new AbortController().signal,
      ),
      entry,
    ).rejects.toThrow(`${entry} has no pod route or compute placement.`);
  }
  expect(host.spawn).not.toHaveBeenCalled();
  expect(host.prepare).not.toHaveBeenCalled();
});
