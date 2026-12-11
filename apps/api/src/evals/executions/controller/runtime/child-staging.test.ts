import { EventEmitter } from 'node:events';
import type * as ChildProcess from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sha256 } from '@malm/contracts';
import { createObjectStore } from '@malm/object-storage';
import type * as ComputeInputs from './compute-inputs.ts';
import type { ChildTransport } from './compute-inputs.ts';
import type { ChildPod } from './child-pod.ts';
import { uploadCapturedFile } from '../capture/transfers.ts';
import {
  ChildRetainError,
  ChildStagingError,
  childOutputName,
  exportAnalysisOutputs,
  exportChildOutputs,
  exportTimeout,
  stageChildInputs,
} from './child-staging.ts';
import { analysisCheckpointSchema } from '@malm/eval-contracts';

const host = vi.hoisted(
  (): {
    spawn: Mock<(command: string, args: string[], options: object) => unknown>;
    stage: Mock<(...args: unknown[]) => Promise<void>>;
    stdout: Buffer;
    outputs: Map<string, Buffer> | undefined;
    code: number | null;
  } => ({ spawn: vi.fn(), stage: vi.fn(), stdout: Buffer.alloc(0), outputs: undefined, code: 0 }),
);

vi.mock('node:child_process', () => ({ spawn: host.spawn, execFile: vi.fn() }));
// Only the transfer is stubbed; its failure type stays real so staging wraps it exactly.
vi.mock('./compute-inputs.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ComputeInputs>()),
  stageRuntimeDirectory: host.stage,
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

class FakeExport extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn();
}

const config: ChildTransport = {
  CONTROLLER_KUBECTL: '/usr/local/bin/kubectl',
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
};
let directory: string;
let pod: ChildPod;
let exports: FakeExport[];

beforeEach(async () => {
  vi.clearAllMocks();
  host.stdout = Buffer.alloc(0);
  host.outputs = undefined;
  host.code = 0;
  exports = [];
  host.spawn.mockImplementation((_command, args) => {
    const child = new FakeExport();
    exports.push(child);
    const path = args.at(-2) ?? '';
    setImmediate(() => {
      child.stdout.end(host.outputs?.get(path) ?? host.stdout);
      child.emit('close', host.code);
    });
    return child;
  });
  directory = await mkdtemp(join(tmpdir(), 'malm-child-'));
  pod = {
    unit: 'malm-report-' + 'a'.repeat(32),
    entry: 'controller-report.js',
    namespace: 'malm-rehearsal',
    name: 'child-' + 'b'.repeat(32),
    uid: randomUUID(),
    node_name: 'node-a',
    node_uid: randomUUID(),
    policy_uid: randomUUID(),
    pod_pids_limit: 192,
    intent_id: randomUUID(),
    journal: join(directory, '.journal'),
    directory,
  };
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

test('output paths allow nested inventory but reject traversal and hidden names', () => {
  for (const path of ['../escape', '/etc/passwd', '.hidden', '..', 'a/../b', 'nested/.hidden']) {
    expect(() => childOutputName(path)).toThrow(ChildRetainError);
  }
  expect(childOutputName('report.html')).toBe('report.html');
  expect(childOutputName('grades/trial/grade.json')).toBe('grades/trial/grade.json');
});

test('a declared output round-trips with its byte bound and hash', async () => {
  const body = Buffer.from('report body');
  host.stdout = Buffer.concat([Buffer.from(body.length.toString() + '\n'), body]);

  const written = await exportChildOutputs(config, pod, [
    { path: 'report.html', maxBytes: 128 * 1024, sha256: sha256(body), bytes: body.length },
  ]);

  expect(written).toStrictEqual([
    { path: 'report.html', bytes: body.length, sha256: sha256(body) },
  ]);
  expect(await readFile(join(directory, 'report.html'), 'utf8')).toBe('report body');
});

test('the streamed body is hashed and counted without buffering the declared size', async () => {
  const chunks = [Buffer.from('abc'), Buffer.from('def'), Buffer.from('ghi')];
  const body = Buffer.concat(chunks);
  host.stdout = Buffer.concat([Buffer.from(body.length.toString() + '\n'), body]);

  const written = await exportChildOutputs(config, pod, [
    { path: 'saved-grading.json', maxBytes: 1024 ** 2, sha256: sha256(body), bytes: body.length },
  ]);

  expect(written).toStrictEqual([
    { path: 'saved-grading.json', bytes: body.length, sha256: sha256(body) },
  ]);
});

test('the pod export command refuses symlinks and non-canonical paths', async () => {
  host.stdout = Buffer.from('missing\n');

  await exportChildOutputs(config, pod, [
    { path: 'interactive-report.html', maxBytes: 1024, optional: true },
  ]);

  const args = host.spawn.mock.calls[0]?.[1] ?? [];
  const script = args[args.lastIndexOf('-c') + 1];
  expect.assert(script);
  const { execFileSync } = await vi.importActual<typeof ChildProcess>('node:child_process');
  execFileSync('/bin/sh', ['-n', '-c', script]);
  expect(args.join(' ')).toContain('[ ! -L "$target" ]');
  expect(args.join(' ')).toContain('realpath -- "$target"');
});

test('an optional output may be absent', async () => {
  host.stdout = Buffer.from('missing\n');

  await expect(
    exportChildOutputs(config, pod, [
      { path: 'interactive-report.html', maxBytes: 1024, optional: true },
    ]),
  ).resolves.toStrictEqual([]);
});

test('a byte mismatch retains the pod', async () => {
  host.stdout = Buffer.concat([Buffer.from('5\n'), Buffer.from('abc')]);

  await expect(
    exportChildOutputs(config, pod, [{ path: 'report.html', maxBytes: 1024 }]),
  ).rejects.toMatchObject({ retain: true, code: 'CHILD_OUTPUT_RETAINED' });
});

test('a declared hash mismatch retains the pod', async () => {
  const body = Buffer.from('different');
  host.stdout = Buffer.concat([Buffer.from(body.length.toString() + '\n'), body]);

  await expect(
    exportChildOutputs(config, pod, [
      { path: 'report.html', maxBytes: 1024, sha256: 'a'.repeat(64), bytes: body.length },
    ]),
  ).rejects.toThrow('declared SHA-256');
});

test('an output over its byte bound retains the pod', async () => {
  host.stdout = Buffer.concat([Buffer.from('2048\n'), Buffer.alloc(2048, 0x61)]);

  await expect(
    exportChildOutputs(config, pod, [{ path: 'report.html', maxBytes: 1024 }]),
  ).rejects.toBeInstanceOf(ChildRetainError);
});

test('the per-file export timeout scales with its declared cap', () => {
  // A fixed timeout would fail a valid large export at the same deadline as a small one.
  expect(exportTimeout(128 * 1024)).toBe(30000);
  expect(exportTimeout(8 * 1024 ** 2)).toBe(38000);
});

test('a stream longer than its declared length is aborted and retained', async () => {
  host.stdout = Buffer.concat([Buffer.from('10\n'), Buffer.alloc(64, 0x61)]);

  await expect(
    exportChildOutputs(config, pod, [{ path: 'report.html', maxBytes: 1024 }]),
  ).rejects.toThrow('exceeds its declared byte bound');
  expect(exports[0]?.kill).toHaveBeenCalled();
  await expect(readFile(join(directory, 'report.html'), 'utf8')).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test('a failed export retains the pod and leaves no pending file', async () => {
  host.code = 1;

  await expect(
    exportChildOutputs(config, pod, [{ path: 'report.html', maxBytes: 1024 }]),
  ).rejects.toMatchObject({ retain: true });
  expect(host.spawn).toHaveBeenCalledTimes(1);
  await expect(readdir(directory)).resolves.toStrictEqual([]);
});

test('input staging streams into the exact pod directory with parents', async () => {
  await stageChildInputs(config, pod, new AbortController().signal);

  expect(host.stage).toHaveBeenCalledWith(
    config,
    {
      pod: { namespace: pod.namespace, name: pod.name, pod_uid: pod.uid },
      source: directory,
      target: directory,
      failure: 'Child input staging failed; the pod never received its invocation.',
      mkdirParents: true,
    },
    expect.any(AbortSignal),
  );
});

test('a staging failure keeps its own code and is never retained', async () => {
  host.stage.mockRejectedValue(new Error('tar failed'));

  const failure = await stageChildInputs(config, pod, new AbortController().signal).catch(
    (error: unknown) => error,
  );

  expect(failure).toBeInstanceOf(ChildStagingError);
  expect(failure).toMatchObject({ code: 'CHILD_STAGING_FAILED' });
  expect(failure).not.toBeInstanceOf(ChildRetainError);
});

test('an exported checkpoint file uploads through the captured-file path', async () => {
  const body = Buffer.from('{"grade":true}');
  host.stdout = Buffer.concat([Buffer.from(body.length.toString() + '\n'), body]);
  const [file] = await exportChildOutputs(config, pod, [
    {
      path: 'grades/trial/grade.json',
      maxBytes: 1024,
      sha256: sha256(body),
      bytes: body.length,
    },
  ]);
  if (!file) {
    throw new Error('The grade file was not exported.');
  }
  const store = createObjectStore({
    endpoint: 'http://127.0.0.1:1',
    region: 'test',
    accessKeyId: 'fixture-access-key',
    secretAccessKey: 'fixture-storage-password',
  });
  const verified = { bucket: 'bucket', key: 'staging', bytes: body.length, sha256: sha256(body) };
  const writeStaging = vi.spyOn(store, 'writeStaging').mockResolvedValue(verified);
  const seal = vi.spyOn(store, 'seal').mockResolvedValue(verified);
  const grant = vi.fn(() => Promise.resolve());

  try {
    await uploadCapturedFile(
      store,
      'bucket',
      { prefix: 'saved', staging: 'trial', grant },
      directory,
      file,
      new AbortController().signal,
    );
  } finally {
    store.close();
  }

  expect(writeStaging).toHaveBeenCalledTimes(1);
  expect(grant).toHaveBeenCalledTimes(2);
  expect(seal).toHaveBeenCalledWith(
    expect.objectContaining({
      key: 'saved/objects/' + sha256(body),
      path: 'grades/trial/grade.json',
      bytes: body.length,
    }),
    'saved/staging/trial/' + sha256(body),
    expect.any(AbortSignal),
  );
});

const framed = (body: Buffer) => Buffer.concat([Buffer.from(body.length.toString() + '\n'), body]);
const analysisManifest = (files: Array<{ path: string; bytes: number; sha256: string }>) =>
  analysisCheckpointSchema.parse({
    protocol: 'evaluation_analysis_v1',
    org_id: randomUUID(),
    evaluation_id: randomUUID(),
    execution_id: randomUUID(),
    analysis_id: randomUUID(),
    source_request_id: randomUUID(),
    source_sha256: 'a'.repeat(64),
    input_sha256: 'b'.repeat(64),
    settings_sha256: 'c'.repeat(64),
    status: 'completed',
    files,
  });

test('analysis preparation exports only its prepared record', async () => {
  const body = Buffer.from(
    JSON.stringify({ input_sha256: 'a'.repeat(64), evidence_bytes: 1, evidence_files: 1 }),
  );
  host.outputs = new Map([['prepared.json', framed(body)]]);

  await expect(exportAnalysisOutputs(config, pod, true)).resolves.toStrictEqual([
    { path: 'prepared.json', bytes: body.length, sha256: sha256(body) },
  ]);
  expect(await readFile(join(directory, 'prepared.json'))).toStrictEqual(body);
});

test('an analysis run exports its record and every declared artifact', async () => {
  const report = Buffer.from('<html>analysis</html>');
  const manifest = analysisManifest([
    { path: 'report.html', bytes: report.length, sha256: sha256(report) },
  ]);
  const record = Buffer.from(JSON.stringify({ directory: join(directory, 'output'), manifest }));
  host.outputs = new Map([
    ['analysis-output.json', framed(record)],
    ['output/report.html', framed(report)],
  ]);

  await expect(exportAnalysisOutputs(config, pod, false)).resolves.toStrictEqual([
    { path: 'analysis-output.json', bytes: record.length, sha256: sha256(record) },
    { path: 'output/report.html', bytes: report.length, sha256: sha256(report) },
  ]);
  expect(await readFile(join(directory, 'output/report.html'))).toStrictEqual(report);
});

test('an analysis directory outside the pod workspace is retained', async () => {
  const report = Buffer.from('<html>analysis</html>');
  const manifest = analysisManifest([
    { path: 'report.html', bytes: report.length, sha256: sha256(report) },
  ]);
  host.outputs = new Map([
    ['analysis-output.json', framed(Buffer.from(JSON.stringify({ directory: '/etc', manifest })))],
  ]);

  await expect(exportAnalysisOutputs(config, pod, false)).rejects.toThrow(
    'Analysis output escapes its private directory; retain the pod.',
  );
});

test('an analysis artifact that differs from its declared hash is retained', async () => {
  const report = Buffer.from('<html>analysis</html>');
  const manifest = analysisManifest([
    { path: 'report.html', bytes: report.length, sha256: 'd'.repeat(64) },
  ]);
  host.outputs = new Map([
    [
      'analysis-output.json',
      framed(Buffer.from(JSON.stringify({ directory: join(directory, 'output'), manifest }))),
    ],
    ['output/report.html', framed(report)],
  ]);

  await expect(exportAnalysisOutputs(config, pod, false)).rejects.toMatchObject({
    retain: true,
    code: 'CHILD_OUTPUT_RETAINED',
  });
});
