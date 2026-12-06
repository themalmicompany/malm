import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sha256 } from '@malm/contracts';
import { createObjectStore } from '@malm/object-storage';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { uploadCapturedFile } from '../capture/transfers.ts';
import type * as ComputeInputs from './compute-inputs.ts';
import { runBoundedChild } from './child.ts';

const host = vi.hoisted(
  (): {
    facts: Map<string, unknown>;
    spawn: Mock<(command: string, args: string[], options: object) => unknown>;
    prepare: Mock<(...args: unknown[]) => Promise<unknown>>;
    stop: Mock<(...args: unknown[]) => Promise<unknown>>;
    release: Mock<(...args: unknown[]) => Promise<unknown>>;
    stage: Mock<(...args: unknown[]) => Promise<void>>;
  } => ({
    facts: new Map(),
    spawn: vi.fn(),
    prepare: vi.fn(),
    stop: vi.fn(),
    release: vi.fn(),
    stage: vi.fn(),
  }),
);

vi.mock('node:child_process', () => ({ spawn: host.spawn, execFile: vi.fn() }));
vi.mock('./child-pod.ts', () => ({
  prepareChildPod: host.prepare,
  preparePreparationPod: vi.fn(),
  assertPreparationPodUid: vi.fn(),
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
// Only the transfer is stubbed; its failure type stays real so staging wraps it exactly.
vi.mock('./compute-inputs.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ComputeInputs>()),
  stageRuntimeDirectory: host.stage,
}));
vi.mock('../state.ts', () => ({
  saveControllerFact: vi.fn((path: string, value: unknown) => {
    host.facts.set(path, value);
    return Promise.resolve();
  }),
}));
// `/proc/self/fd` descriptor walking is Linux-only; the portable stand-in opens the
// same path and still enforces the declared byte count.
vi.mock('../capture/files.ts', async () => {
  const { open } = await import('node:fs/promises');
  return {
    openCaptureFile: async (directory: string, path: string, bytes: number) => {
      const handle = await open(join(directory, path), 'r');
      const info = await handle.stat();
      if (!info.isFile() || info.size !== bytes) {
        await handle.close();
        throw new Error('Capture file differs from its declared inventory.');
      }
      return handle;
    },
  };
});

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn();
}

const artifact = 'a'.repeat(64);
const image = 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64);
const unit = 'malm-saved-grade-' + 'c'.repeat(32);
const now = '2026-11-26T10:00:00.000Z';
let directory: string;
let child: FakeChild;
let handle: {
  unit: string;
  entry: 'controller-grade.js';
  namespace: string;
  name: string;
  uid: string;
  node_name: string;
  node_uid: string;
  policy_uid: string;
  pod_pids_limit: 192;
  intent_id: string;
  journal: string;
  directory: string;
};
let manifest: Buffer;
let grade: Buffer;
let outputs: Map<string, Buffer>;

const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: artifact,
  CONTROLLER_COMPUTE_IMAGE: image,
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
});

const framed = (body: Buffer) => Buffer.concat([Buffer.from(body.length.toString() + '\n'), body]);

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
  host.facts.clear();
  directory = await mkdtemp(join(tmpdir(), 'malm-child-grade-'));
  grade = Buffer.from('{"grade":true}');
  manifest = Buffer.from(
    JSON.stringify({
      files: [
        { path: 'execution.json', bytes: 1, sha256: 'a'.repeat(64) },
        {
          path: 'grades/trial/grade.json',
          bytes: grade.length,
          sha256: sha256(grade),
        },
      ],
    }),
  );
  handle = {
    unit,
    entry: 'controller-grade.js',
    namespace: 'malm-rehearsal',
    name: 'child-' + 'd'.repeat(32),
    uid: randomUUID(),
    node_name: 'node-a',
    node_uid: randomUUID(),
    policy_uid: randomUUID(),
    pod_pids_limit: 192,
    intent_id: randomUUID(),
    journal: join(directory, '.journal'),
    directory,
  };
  child = new FakeChild();
  outputs = new Map([
    ['saved-grading.json', framed(manifest)],
    ['grades/trial/grade.json', framed(grade)],
  ]);
  host.prepare.mockResolvedValue(handle);
  host.stop.mockResolvedValue({});
  host.release.mockResolvedValue(undefined);
  host.stage.mockResolvedValue(undefined);
  host.spawn.mockImplementation((_command, args) => {
    // The main exec now forks its entry through a shell too; the export exec is
    // the one that carries the `export` positional.
    if (!args.includes('export')) {
      return child;
    }
    const path = args[args.length - 2] ?? '';
    const exported = new FakeChild();
    setImmediate(() => {
      const body = outputs.get(path);
      if (body) {
        exported.stdout.end(body);
        exported.emit('close', 0);
        return;
      }
      exported.emit('close', 3);
    });
    return exported;
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

const run = (signal = new AbortController().signal) =>
  runBoundedChild(
    config,
    {
      unit,
      directory,
      entry: 'controller-grade.js',
      diskMiB: 128,
      invocation: {
        source: { files: [{ path: 'execution.json', bytes: 1, sha256: 'a'.repeat(64) }] },
        baseline: null,
      },
    },
    signal,
  );

const greet = (line = 'ready ' + handle.uid + ' ' + artifact + '\n') => {
  child.stdout.write(line);
};

test('a pod grade exports every new manifest file and journals exact outputs', async () => {
  const promise = run();
  await new Promise((resolve) => setImmediate(resolve));
  expect(host.spawn).toHaveBeenCalled();
  greet();
  child.stdout.write(
    JSON.stringify({
      path: join(directory, 'saved-grading.json'),
      sha256: sha256(manifest),
      bytes: manifest.length,
      resources: {
        memory_max: '805306368',
        swap_max: '0',
        pids_max: 'max',
        cpu_max: '50000 100000',
        memory_peak: '1',
      },
    }) + '\n',
  );
  child.stdout.end();
  child.emit('close', 0);

  await expect(promise).resolves.toMatchObject({ code: 0 });
  expect(await readFile(join(directory, 'grades/trial/grade.json'))).toStrictEqual(grade);
  expect(host.facts.get(join(directory, '.journal', 'outputs.json'))).toStrictEqual({
    files: [
      { path: 'saved-grading.json', bytes: manifest.length, sha256: sha256(manifest) },
      {
        path: 'grades/trial/grade.json',
        bytes: grade.length,
        sha256: sha256(grade),
      },
    ],
    observed_at: now,
  });
  expect(host.stop).toHaveBeenCalledTimes(1);

  // The exported file uploads through the same captured-file path saved/main.ts uses.
  const store = createObjectStore({
    endpoint: 'http://127.0.0.1:1',
    region: 'test',
    accessKeyId: 'fixture-access-key',
    secretAccessKey: 'fixture-storage-password',
  });
  vi.spyOn(store, 'writeStaging').mockResolvedValue({
    bucket: 'bucket',
    key: 'staging',
    bytes: grade.length,
    sha256: sha256(grade),
  });
  const seal = vi.spyOn(store, 'seal').mockResolvedValue({
    bucket: 'bucket',
    key: 'sealed',
    bytes: grade.length,
    sha256: sha256(grade),
  });
  try {
    await uploadCapturedFile(
      store,
      'bucket',
      { prefix: 'saved', staging: 'trial', grant: vi.fn(() => Promise.resolve()) },
      directory,
      {
        path: 'grades/trial/grade.json',
        bytes: grade.length,
        sha256: sha256(grade),
      },
      new AbortController().signal,
    );
  } finally {
    store.close();
  }
  expect(seal).toHaveBeenCalledWith(
    expect.objectContaining({
      key: 'saved/objects/' + sha256(grade),
      path: 'grades/trial/grade.json',
    }),
    'saved/staging/trial/' + sha256(grade),
    expect.any(AbortSignal),
  );
});

test('an over-declared export retains the pod instead of stopping it', async () => {
  outputs.set('grades/trial/grade.json', framed(Buffer.alloc(4096, 0x61)));
  const promise = run();
  await new Promise((resolve) => setImmediate(resolve));
  expect(host.spawn).toHaveBeenCalled();
  greet();
  child.stdout.write(
    JSON.stringify({
      path: join(directory, 'saved-grading.json'),
      sha256: sha256(manifest),
      bytes: manifest.length,
      resources: {
        memory_max: '805306368',
        swap_max: '0',
        pids_max: 'max',
        cpu_max: '50000 100000',
        memory_peak: '1',
      },
    }) + '\n',
  );
  child.stdout.end();
  child.emit('close', 0);

  await expect(promise).rejects.toMatchObject({ code: 'CHILD_OUTPUT_RETAINED' });
  expect(host.stop).not.toHaveBeenCalled();
  expect(host.release).not.toHaveBeenCalled();
  // The retain reason is journaled so a later confirm or stop site refuses the pod.
  const retained = host.facts.get(join(handle.journal, 'retained.json'));
  expect(retained).toMatchObject({ observed_at: now });
  expect(JSON.stringify(retained)).toContain(
    'reason":"Child output differs from its declared byte count.',
  );
});

test('a staging failure releases the unverified pod and never spawns the entry', async () => {
  host.stage.mockRejectedValue(new Error('tar failed'));

  await expect(run()).rejects.toMatchObject({ code: 'CHILD_STAGING_FAILED' });
  expect(host.spawn).not.toHaveBeenCalled();
  expect(host.release).toHaveBeenCalledWith(config, handle);
  expect(host.stop).not.toHaveBeenCalled();
});

test('an abort before the invocation releases the pod instead of retaining it', async () => {
  const controller = new AbortController();
  const promise = run(controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  expect(host.spawn).toHaveBeenCalled();
  controller.abort();
  expect(child.kill).toHaveBeenCalled();
  child.stdout.end();
  child.emit('close', 1);

  await expect(promise).rejects.toThrow();
  expect(host.release).toHaveBeenCalledWith(config, handle);
  expect(host.stop).not.toHaveBeenCalled();
});
