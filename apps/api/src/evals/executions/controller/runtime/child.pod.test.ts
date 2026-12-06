import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { beforeEach, expect, test, vi, type Mock } from 'vitest';
import { randomUUID } from 'node:crypto';
import { MTEST_LINEAR_QUERY_VERSION, MTEST_PROJECT, MTEST_TEAM } from '@malm/eval-contracts';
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

test('pod mode prepares, stages, then execs the sealed entry without a token stream', async () => {
  const write = vi.spyOn(child.stdin, 'write');
  const promise = runBoundedChild(config, input, new AbortController().signal);
  await vi.waitFor(() => {
    expect(host.spawn).toHaveBeenCalled();
  });

  expect(host.order).toStrictEqual(['prepare', 'stage', 'spawn']);
  expect(host.spawn.mock.calls[0]?.[0]).toBe(config.CONTROLLER_KUBECTL);
  expect(host.spawn.mock.calls[0]?.[1]).toStrictEqual([
    '--kubeconfig',
    config.CONTROLLER_KUBECONFIG,
    '-n',
    'malm-rehearsal',
    'exec',
    '-i',
    'pod/' + podHandle.name,
    '-c',
    'runtime',
    '--',
    '/bin/sh',
    '-c',
    '"$@"; exit $?',
    'sh',
    '/usr/local/bin/node',
    '/opt/malm/eval/dist/controller-report.js',
  ]);
  expect(write).not.toHaveBeenCalled();

  const end = vi.spyOn(child.stdin, 'end');
  child.stdout.write('ready ' + podHandle.uid + ' ' + artifact + '\n');
  expect(end).toHaveBeenCalledWith(JSON.stringify(input.invocation) + '\n');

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
  child.stdout.write(reportReply);
  child.stdout.end();
  child.emit('close', 0);

  await expect(promise).resolves.toStrictEqual({
    code: 0,
    stdout: reportReply,
    stderr: '',
  });
  // A reply that declares no interactive report exports only the declared page.
  expect(host.export.mock.calls[0]?.[2]).toStrictEqual([
    { path: 'report.html', maxBytes: 128 * 1024, sha256: 'a'.repeat(64), bytes: 2 },
  ]);
  expect(host.order).toStrictEqual(['prepare', 'stage', 'spawn', 'export', 'stop']);
});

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

test('aborting before the invocation releases the pod and retains nothing', async () => {
  const controller = new AbortController();
  const promise = runBoundedChild(config, input, controller.signal);
  await vi.waitFor(() => {
    expect(host.spawn).toHaveBeenCalled();
  });
  controller.abort();
  expect(child.kill).toHaveBeenCalled();
  child.stdout.end();
  child.emit('close', 1);

  await expect(promise).rejects.toThrow();
  expect(host.release).toHaveBeenCalledWith(config, podHandle);
  expect(host.stop).not.toHaveBeenCalled();
});

test('a staging failure releases the pod instead of stopping it', async () => {
  host.stage.mockImplementation(() => {
    host.order.push('stage');
    return Promise.reject(new Error('tar failed'));
  });

  await expect(runBoundedChild(config, input, new AbortController().signal)).rejects.toThrow(
    'tar failed',
  );
  expect(host.spawn).not.toHaveBeenCalled();
  expect(host.order).toStrictEqual(['prepare', 'stage', 'release']);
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
    ...podHandle,
    unit: analysisUnit,
    entry: 'controller-analysis-prepare.js' as const,
  };
  host.prepare.mockResolvedValue(handle);
  const promise = runBoundedChild(
    config,
    {
      unit: analysisUnit,
      directory,
      entry: 'controller-analysis-prepare.js',
      diskMiB: 384,
      invocation: { directory },
    },
    new AbortController().signal,
  );
  await vi.waitFor(() => {
    expect(host.spawn).toHaveBeenCalled();
  });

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

  child.stdout.write('ready ' + handle.uid + ' ' + artifact + '\n');
  child.stdout.write('{"ok":true}\n');
  child.stdout.end();
  child.emit('close', 0);

  await expect(promise).resolves.toMatchObject({ code: 0 });
  expect(host.exportAnalysis).toHaveBeenCalledWith(config, handle, true);
  expect(host.export).not.toHaveBeenCalled();
  expect(host.stop).toHaveBeenCalledTimes(1);
});

test('the inspector runs as its own pod kind without staging or export', async () => {
  const handle = { ...podHandle, unit: inspectorUnit, entry: 'linear-inspector.js' as const };
  host.prepare.mockResolvedValue(handle);
  const promise = runBoundedChild(
    config,
    {
      unit: inspectorUnit,
      directory,
      entry: 'linear-inspector.js',
      diskMiB: 16,
      invocation: observationInvocation,
    },
    new AbortController().signal,
  );
  await vi.waitFor(() => {
    expect(host.spawn).toHaveBeenCalled();
  });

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
  expect(host.stage).not.toHaveBeenCalled();
  expect(host.spawn.mock.calls[0]?.[1]).toStrictEqual([
    '--kubeconfig',
    config.CONTROLLER_KUBECONFIG,
    '-n',
    'malm-rehearsal',
    'exec',
    '-i',
    'pod/' + handle.name,
    '-c',
    'runtime',
    '--',
    '/bin/sh',
    '-c',
    '"$@"; exit $?',
    'sh',
    '/usr/local/bin/node',
    '/opt/malm/eval/dist/linear-inspector.js',
  ]);

  const reply = JSON.stringify({ protocol: 'linear_mtest_snapshot_v1' }) + '\n';
  child.stdout.write('ready ' + handle.uid + ' ' + artifact + '\n');
  child.stdout.write(reply);
  child.stdout.end();
  child.emit('close', 0);

  await expect(promise).resolves.toStrictEqual({ code: 0, stdout: reply, stderr: '' });
  expect(host.export).not.toHaveBeenCalled();
  expect(host.exportAnalysis).not.toHaveBeenCalled();
  expect(host.stop).toHaveBeenCalledTimes(1);
});

const preparationUnit = 'malm-preparation-' + 'a'.repeat(32);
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
      model_calls: 0,
      model_tokens: 0,
    },
  },
};
const preparationHandle = {
  ...podHandle,
  unit: preparationUnit,
  entry: 'controller-prepare.js' as const,
  namespace: 'malm-preparation',
  name: 'preparation-' + 'e'.repeat(32),
  pod_pids_limit: 128 as const,
};

test('a preparation pod receives its invocation without a greeting and is released by UID', async () => {
  host.preparePreparation.mockResolvedValue(preparationHandle);
  const input = {
    unit: preparationUnit,
    directory,
    entry: 'controller-prepare.js' as const,
    diskMiB: 8192,
    invocation: preparationInvocation,
  };
  const end = vi.spyOn(child.stdin, 'end');
  const promise = runBoundedChild(config, input, new AbortController().signal);
  await vi.waitFor(() => {
    expect(host.spawn).toHaveBeenCalled();
  });

  expect(host.order).toStrictEqual(['uid', 'stage', 'uid', 'spawn']);
  expect(host.preparePreparation).toHaveBeenCalledWith(
    config,
    { unit: preparationUnit, directory, diskMiB: 8192, cpuMillis: 1750, memoryMiB: 1536 },
    expect.any(AbortSignal),
  );
  expect(host.spawn.mock.calls[0]?.[1]).toStrictEqual([
    '--kubeconfig',
    config.CONTROLLER_KUBECONFIG,
    '-n',
    'malm-preparation',
    'exec',
    '-i',
    'pod/' + preparationHandle.name,
    '-c',
    'runtime',
    '--',
    '/bin/sh',
    '-c',
    '[ "$MALM_RUNTIME_POD_UID" = "$1" ] || { echo "preparation pod UID mismatch" >&2; exit 126; }; shift; "$@"; exit $?',
    'sh',
    preparationHandle.uid,
    '/usr/local/bin/node',
    '/opt/malm/eval/dist/controller-prepare.js',
  ]);
  expect(end).toHaveBeenCalledWith(JSON.stringify(input.invocation) + '\n');

  const reply =
    JSON.stringify({
      outcome: 'failed',
      stopped: {
        schema_version: 1,
        preparation_sha256: 'a'.repeat(64),
        drained_sha256: 'b'.repeat(64),
        stopped_sha256: 'c'.repeat(64),
        operations: 0,
      },
    }) + '\n';
  child.stdout.write(reply);
  child.stdout.end();
  child.emit('close', 0);

  await expect(promise).resolves.toStrictEqual({ code: 0, stdout: reply, stderr: '' });
  expect(host.release).toHaveBeenCalledWith(config, preparationHandle);
  expect(host.stop).not.toHaveBeenCalled();
  expect(host.export).not.toHaveBeenCalled();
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

test('a failed UID check before the invocation still releases the pod by UID', async () => {
  host.preparePreparation.mockResolvedValue(preparationHandle);
  host.assertUid
    .mockImplementationOnce(() => {
      host.order.push('uid');
      return Promise.resolve({});
    })
    .mockRejectedValueOnce(new Error('kubectl get failed'));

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
  ).rejects.toThrow('kubectl get failed');

  expect(host.spawn).not.toHaveBeenCalled();
  expect(host.release).toHaveBeenCalledWith(config, preparationHandle);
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
