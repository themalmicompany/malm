import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { beforeEach, expect, test, vi, type Mock } from 'vitest';
import { randomUUID } from 'node:crypto';
import { MTEST_LINEAR_QUERY_VERSION, MTEST_PROJECT, MTEST_TEAM } from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { runBoundedChild } from './child.ts';

/** Offline and inspector children run through Malm's Kubernetes environment. */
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
    child: {
      stage: Mock<(...args: unknown[]) => Promise<unknown>>;
      invoke: Mock<(...args: unknown[]) => Promise<unknown>>;
      export: Mock<(...args: unknown[]) => Promise<unknown>>;
    };
    writeFile: Mock<(...args: unknown[]) => Promise<void>>;
    rm: Mock<(...args: unknown[]) => Promise<void>>;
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
    child: { stage: vi.fn(), invoke: vi.fn(), export: vi.fn() },
    writeFile: vi.fn(),
    rm: vi.fn(),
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
vi.mock('../sandbox/kubernetes-child.ts', () => ({ kubernetesChild: host.child }));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  writeFile: host.writeFile,
  rm: host.rm,
}));
vi.mock('./child-staging.ts', () => ({
  ChildRetainError: host.Retain,
  stageChildInputs: host.stage,
  exportChildOutputs: host.export,
  exportAnalysisOutputs: host.exportAnalysis,
  childOutputName: (path: string) => path,
  exportTimeout: () => 30000,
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
/** A report pod Malm's Kubernetes environment placed: every later call goes through it. */
const environmentPod = {
  namespace: podHandle.namespace,
  name: podHandle.name,
  intent_id: podHandle.intent_id,
  image,
  profile: 'offline' as const,
  directory,
};
const envHandle = { ...podHandle, environment: environmentPod };
const greeting = 'ready ' + podHandle.uid + ' ' + 'a'.repeat(64) + '\n';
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
    return Promise.resolve(envHandle);
  });
  host.child.stage.mockImplementation(() => {
    host.order.push('stage');
    return Promise.resolve({ staged_bytes: 1 });
  });
  host.child.invoke.mockImplementation(() => {
    host.order.push('invoke');
    return Promise.resolve({ code: 0, stdout: greeting + '{"ok":true}\n', stderr: '' });
  });
  host.child.export.mockImplementation(() => {
    host.order.push('export');
    return Promise.resolve({ state: 'present', bytes: 2, sha256: 'a'.repeat(64) });
  });
  host.writeFile.mockResolvedValue(undefined);
  host.rm.mockResolvedValue(undefined);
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

const reportReply =
  JSON.stringify({
    path: join(directory, 'report.html'),
    bytes: 2,
    sha256: 'a'.repeat(64),
    resources: {
      memory_max: '805306368',
      swap_max: '0',
      pids_max: 'max',
      cpu_max: '50000 100000',
      memory_peak: '1',
    },
  }) + '\n';

test('an offline pod stages, then runs once with its invocation uploaded as a file', async () => {
  host.child.invoke.mockImplementation(() => {
    host.order.push('invoke');
    return Promise.resolve({ code: 0, stdout: greeting + reportReply, stderr: '' });
  });

  await expect(runBoundedChild(config, input, new AbortController().signal)).resolves.toStrictEqual(
    { code: 0, stdout: reportReply, stderr: '' },
  );

  expect(host.order).toStrictEqual(['prepare', 'stage', 'invoke', 'export', 'stop']);
  expect(host.spawn).not.toHaveBeenCalled();
  const target = { pod: environmentPod, journal: envHandle.journal, uid: envHandle.uid };
  expect(host.child.stage).toHaveBeenCalledWith(config, target, expect.any(AbortSignal));
  const invocationFile = host.writeFile.mock.calls[0]?.[0];
  expect(invocationFile).toMatch(
    new RegExp('^' + directory + '/\\.malm-invocation-[0-9a-f-]{36}\\.json$', 'u'),
  );
  expect(host.writeFile).toHaveBeenCalledWith(
    invocationFile,
    JSON.stringify(input.invocation) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  expect(host.child.invoke).toHaveBeenCalledWith(
    config,
    { ...target, entry: 'controller-report.js', invocationFile },
    expect.any(AbortSignal),
  );
  expect(host.rm).toHaveBeenCalledWith(invocationFile, { force: true });
  // A reply that declares no interactive report exports only the declared page.
  expect(host.child.export).toHaveBeenCalledWith(
    config,
    { ...target, output: { path: 'report.html', max_bytes: 128 * 1024, optional: false } },
    30000,
  );
  expect(host.export).not.toHaveBeenCalled();
  expect(host.stop).toHaveBeenCalledWith(config, envHandle);
  expect(host.release).not.toHaveBeenCalled();
});

test('an exported output whose SHA-256 differs is removed and its pod retained', async () => {
  host.child.invoke.mockResolvedValue({ code: 0, stdout: greeting + reportReply, stderr: '' });
  host.child.export.mockResolvedValue({ state: 'present', bytes: 2, sha256: 'b'.repeat(64) });

  await expect(runBoundedChild(config, input, new AbortController().signal)).rejects.toThrow(
    'Child output differs from its declared byte count or SHA-256.',
  );
  expect(host.rm).toHaveBeenCalledWith(join(directory, 'report.html'), { force: true });
  expect(host.stop).not.toHaveBeenCalled();
  expect(host.release).not.toHaveBeenCalled();
});

test('an offline child with a different greeting is rejected and stopped by UID', async () => {
  host.child.invoke.mockResolvedValue({
    code: 0,
    stdout: 'ready other ' + artifact + '\n{}\n',
    stderr: '',
  });

  await expect(runBoundedChild(config, input, new AbortController().signal)).rejects.toThrow(
    'Child pod stream belongs to a different pod or release.',
  );
  // The invocation may have reached the pod, so it is stopped with its full proof.
  expect(host.stop).toHaveBeenCalledWith(config, envHandle);
  expect(host.release).not.toHaveBeenCalled();
  expect(host.child.export).not.toHaveBeenCalled();
});

test('an offline child whose output ends mid-line is rejected', async () => {
  host.child.invoke.mockResolvedValue({ code: 0, stdout: greeting + '{"ok":', stderr: '' });

  await expect(runBoundedChild(config, input, new AbortController().signal)).rejects.toThrow(
    'incomplete controller frame',
  );
  expect(host.stop).toHaveBeenCalledTimes(1);
});

test('an abort before the invoke releases the offline pod and never invokes it', async () => {
  const controller = new AbortController();
  host.child.stage.mockImplementation(() => {
    controller.abort();
    return Promise.resolve({ staged_bytes: 1 });
  });

  await expect(runBoundedChild(config, input, controller.signal)).rejects.toThrow();
  expect(host.child.invoke).not.toHaveBeenCalled();
  expect(host.writeFile).not.toHaveBeenCalled();
  expect(host.release).toHaveBeenCalledWith(config, envHandle);
  expect(host.stop).not.toHaveBeenCalled();
});

test('cancelling a running offline child kills its invoke and stops the pod by UID', async () => {
  const controller = new AbortController();
  host.child.invoke.mockImplementation((_config, _target, signal) => {
    controller.abort();
    expect(signal).toBe(controller.signal);
    return Promise.reject(new Error('The invoke helper was killed.'));
  });

  await expect(runBoundedChild(config, input, controller.signal)).rejects.toThrow(
    'The invoke helper was killed.',
  );
  expect(host.rm).toHaveBeenCalledTimes(1);
  expect(host.stop).toHaveBeenCalledWith(config, envHandle);
  expect(host.release).not.toHaveBeenCalled();
});

test('a staging failure releases the pod instead of stopping it', async () => {
  host.child.stage.mockImplementation(() => {
    host.order.push('stage');
    return Promise.reject(new Error('tar failed'));
  });

  await expect(runBoundedChild(config, input, new AbortController().signal)).rejects.toThrow(
    'tar failed',
  );
  expect(host.spawn).not.toHaveBeenCalled();
  expect(host.order).toStrictEqual(['prepare', 'stage', 'release']);
  expect(host.child.invoke).not.toHaveBeenCalled();
  expect(host.stop).not.toHaveBeenCalled();
});

const analysisUnit = 'malm-analysis-' + 'e'.repeat(32);
const inspectorUnit = 'malm-observe-' + 'f'.repeat(32);
const observationInvocation = {
  protocol: 'linear_mtest_inspection_v1' as const,
  issue_id: randomUUID(),
  expected_team: { id: MTEST_TEAM.id, key: MTEST_TEAM.key },
  expected_project: { id: MTEST_PROJECT.id, name: MTEST_PROJECT.name },
  query_version: MTEST_LINEAR_QUERY_VERSION,
  address: '93.184.216.34',
  read_token: 'lin_api_fixture',
};

test('analysis preparation runs as the offline pod kind and exports only its record', async () => {
  const handle = {
    ...envHandle,
    unit: analysisUnit,
    entry: 'controller-analysis-prepare.js' as const,
  };
  host.prepare.mockResolvedValue(handle);

  await expect(
    runBoundedChild(
      config,
      {
        unit: analysisUnit,
        directory,
        entry: 'controller-analysis-prepare.js',
        diskMiB: 384,
        invocation: { directory },
      },
      new AbortController().signal,
    ),
  ).resolves.toMatchObject({ code: 0 });

  expect(host.prepare).toHaveBeenCalledWith(
    config,
    {
      unit: analysisUnit,
      entry: 'controller-analysis-prepare.js',
      profile: 'offline',
      directory,
      diskMiB: 384,
    },
    expect.any(AbortSignal),
  );
  expect(host.child.export).toHaveBeenCalledTimes(1);
  expect(host.child.export.mock.calls[0]?.[1]).toMatchObject({
    output: { path: 'prepared.json', optional: false },
  });
  expect(host.exportAnalysis).not.toHaveBeenCalled();
  expect(host.export).not.toHaveBeenCalled();
  expect(host.stop).toHaveBeenCalledTimes(1);
});

test('the inspector runs as its own pod kind without staging or export', async () => {
  const handle = {
    ...envHandle,
    unit: inspectorUnit,
    entry: 'linear-inspector.js' as const,
    environment: {
      ...environmentPod,
      profile: 'inspector' as const,
      address: observationInvocation.address,
    },
  };
  host.prepare.mockResolvedValue(handle);
  const reply = JSON.stringify({ protocol: 'linear_mtest_snapshot_v1' }) + '\n';
  host.child.invoke.mockResolvedValue({ code: 0, stdout: greeting + reply, stderr: '' });

  await expect(
    runBoundedChild(
      config,
      {
        unit: inspectorUnit,
        directory,
        entry: 'linear-inspector.js',
        diskMiB: 16,
        invocation: observationInvocation,
      },
      new AbortController().signal,
    ),
  ).resolves.toStrictEqual({ code: 0, stdout: reply, stderr: '' });

  expect(host.prepare).toHaveBeenCalledWith(
    config,
    {
      unit: inspectorUnit,
      entry: 'linear-inspector.js',
      profile: 'inspector',
      directory,
      diskMiB: 16,
      address: observationInvocation.address,
    },
    expect.any(AbortSignal),
  );
  expect(host.child.stage).not.toHaveBeenCalled();
  expect(host.child.invoke.mock.calls[0]?.[1]).toMatchObject({
    pod: handle.environment,
    entry: 'linear-inspector.js',
  });
  // The invocation carries the read token: its file is removed once the invoke returns.
  expect(host.rm).toHaveBeenCalledTimes(1);
  expect(host.child.export).not.toHaveBeenCalled();
  expect(host.spawn).not.toHaveBeenCalled();
  expect(host.stop).toHaveBeenCalledTimes(1);
});
