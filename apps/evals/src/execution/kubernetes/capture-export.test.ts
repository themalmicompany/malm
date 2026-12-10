import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerTrialCheckpointSchema } from '@malm/eval-contracts';
import { exportComputeCapture } from './capture-export.ts';

const release = 'a'.repeat(64);
const host = vi.hoisted(() => ({ files: new Map<string, Buffer>() }));
vi.mock('./bounded-scope.ts', () => ({
  computeGreeting: () => Promise.resolve({ release: 'a'.repeat(64) }),
}));
vi.mock('node:fs/promises', () => ({
  lstat: () =>
    host.files.size
      ? Promise.resolve({})
      : Promise.reject(Object.assign(new Error('absent'), { code: 'ENOENT' })),
}));
vi.mock(import('../../supervision/capture/files.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  reader: () =>
    Promise.resolve({
      read: (path: string) => Promise.resolve(host.files.get(path) ?? null),
      list: () => Promise.resolve([]),
      close: () => Promise.resolve(),
    }),
}));

const id = '10000000-0000-4000-8000-000000000001';
const trial = 'scenario-0-coding-agent-0-repeat-0';
const record = 'trials/' + trial + '/attempts/1/trial.json';
const files = [
  { path: 'execution.json', bytes: Buffer.from('{"execution":true}\n') },
  { path: record, bytes: Buffer.from('{"trial":true}\n') },
];
const manifest = canonicalJson(
  toJsonValue(
    controllerTrialCheckpointSchema.parse({
      org_id: id,
      execution_id: id,
      trial_id: trial,
      attempt: 1,
      request_id: id,
      controller_id: id,
      controller_epoch: 1,
      protocol: 'trial_capture_v1',
      owner_epoch: 1,
      schema_version: 1,
      evaluation_id: id,
      action_revision: 1,
      sequence: 1,
      status: 'failed',
      config_sha256: release,
      preparation_sha256: release,
      input_sha256: release,
      release_hash: release,
      attempts: [{ trial_id: trial, attempt: 1, status: 'failed', record, grade: null }],
      files: files.map(({ path, bytes }) => ({
        path,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })),
    }),
  ),
).bytes;

let ended: (() => void) | undefined;
let output: Buffer[];
beforeEach(() => {
  host.files.clear();
  ended = undefined;
  output = [];
  // The exporter registers one listener: the end of the controller's stdin.
  vi.spyOn(process.stdin, 'once').mockImplementation((_event, listener) => {
    ended = () => {
      listener();
    };
    return process.stdin;
  });
  vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  vi.spyOn(process.stdout, 'write').mockImplementation((bytes, ...rest) => {
    output.push(Buffer.from(bytes));
    rest.find((value) => typeof value === 'function')?.();
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Runs the exporter and reports whether it exited before the controller closed stdin. */
const exportAndCloseStdin = async () => {
  let exited = false;
  const exported = exportComputeCapture('file:///unused', trial, '1').then(() => {
    exited = true;
  });
  await vi.waitFor(() => {
    expect(ended).toBeTypeOf('function');
  });
  await new Promise((resolve) => setImmediate(resolve));
  const exitedBeforeStdinClosed = exited;
  ended?.();
  await exported;
  return { output: Buffer.concat(output), exitedBeforeStdinClosed };
};

test('writes the whole checkpoint, then exits only after the controller closes stdin', async () => {
  host.files.set('manifest.json', Buffer.from(manifest));
  for (const { path, bytes } of files) {
    host.files.set('files/' + path, bytes);
  }
  expect(await exportAndCloseStdin()).toStrictEqual({
    output: Buffer.concat([manifest, Buffer.from('\n'), ...files.map(({ bytes }) => bytes)]),
    exitedBeforeStdinClosed: false,
  });
});

test('reports a missing checkpoint, then exits only after the controller closes stdin', async () => {
  expect(await exportAndCloseStdin()).toStrictEqual({
    output: Buffer.from('checkpoint missing\n'),
    exitedBeforeStdinClosed: false,
  });
});
