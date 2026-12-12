import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import type { ObjectStore } from '@malm/object-storage';
import { openDatabase, type Database } from '../../../../database/connection.ts';
import { controllerConfig } from '../config.fixture.ts';
import { captureControllerAttempt } from './main.ts';
import { kubernetesProofRecord, kubernetesSandboxRecord } from '../sandbox/kubernetes.ts';

const host = vi.hoisted(() => ({
  facts: new Map<string, unknown>(),
  saved: new Array<string>(),
  calls: new Array<string>(),
  readCaptureOutcome: vi.fn<() => Promise<unknown>>(),
  kubernetesControl: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  captureState: vi.fn<() => string | undefined>(),
  holdTrialFinalization: vi.fn<(...args: unknown[]) => Promise<void>>(),
  planTrialCapture: vi.fn<(...args: unknown[]) => Promise<void>>(),
  reserveTrialCaptureFile:
    vi.fn<(pool: unknown, scope: unknown, reservation: { index: number }) => Promise<unknown>>(),
  finishTrialCaptureFile: vi.fn<(...args: unknown[]) => Promise<void>>(),
  reserveTrialCaptureVerification: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  finishTrialCaptureVerification: vi.fn<(...args: unknown[]) => Promise<void>>(),
  applyTrialCapture: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  verifyTrialCapture: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  writeStaging: vi.fn<ObjectStore['writeStaging']>(),
}));

// Local facts live in a map keyed by file name; each test seeds only what it needs.
vi.mock('../state.ts', () => {
  const name = (path: string) => path.split('/').at(-1) ?? '';
  return {
    optionalControllerFact: (path: string) => Promise.resolve(host.facts.get(name(path)) ?? null),
    readControllerFact: (path: string) =>
      host.facts.has(name(path))
        ? Promise.resolve(host.facts.get(name(path)))
        : Promise.reject(new Error(`Missing fixture fact ${name(path)}.`)),
    saveControllerFact: (path: string, value: unknown) => {
      host.saved.push(name(path));
      host.calls.push('save ' + name(path));
      host.facts.set(name(path), value);
      return Promise.resolve();
    },
  };
});
vi.mock('./collect.ts', () => ({
  collectControllerCapture: () => Promise.resolve(captured),
}));
vi.mock('./outcome.ts', () => ({ readCaptureOutcome: host.readCaptureOutcome }));
vi.mock('../control.ts', () => ({ kubernetesControl: host.kubernetesControl }));
vi.mock('../ownership.ts', () => ({
  withControllerAttempt: (
    _pool: unknown,
    _scope: unknown,
    work: (client: unknown, row: unknown) => Promise<unknown>,
  ) =>
    work(null, {
      capture: { state: host.captureState() },
      sandbox: kubernetesSandboxRecord(identity, scope.request_id),
    }),
}));
vi.mock('../ownership-release.ts', () => ({
  holdTrialFinalization: host.holdTrialFinalization,
}));
vi.mock('./plans.ts', () => ({
  planTrialCapture: host.planTrialCapture,
  reserveTrialCaptureFile: host.reserveTrialCaptureFile,
  finishTrialCaptureFile: host.finishTrialCaptureFile,
  reserveTrialCaptureVerification: host.reserveTrialCaptureVerification,
  finishTrialCaptureVerification: host.finishTrialCaptureVerification,
}));
vi.mock('./plans-apply.ts', () => ({ applyTrialCapture: host.applyTrialCapture }));
vi.mock('./verify.ts', () => ({
  trialCaptureStaging: (...parts: unknown[]) => JSON.stringify(parts),
  verifyTrialCapture: host.verifyTrialCapture,
}));
vi.mock('./files.ts', () => ({
  openCaptureFile: () =>
    Promise.resolve({ createReadStream: () => 'stream', close: () => Promise.resolve() }),
}));

const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
const otherScope = { ...scope, attempt: 2 };
const hash = 'e'.repeat(64);
const identity = {
  namespace: 'malm-trials',
  name: 'trial-' + 'f'.repeat(32),
  uid: 'pod',
  disk_uid: 'disk',
};
const manifest = {
  org_id: scope.org_id,
  evaluation_id: '50000000-0000-4000-8000-000000000001',
  execution_id: scope.execution_id,
  trial_id: scope.trial_id,
  attempt: scope.attempt,
  files: [{}, {}],
};
const captured = { sha256: hash, manifest, directory: '/capture' };
const freshProof = () =>
  kubernetesProofRecord({
    identity,
    node_runtime_absent: true,
    observed_at: new Date().toISOString(),
  });
const file = (index: number) => ({
  file: { path: `file-${String(index)}`, bytes: 3, sha256: 'a'.repeat(64) },
  transfer: { id: `transfer-${String(index)}` },
});
const verified = { scope, sha256: hash, token: 'verify-token', reference: 'ref', outcome: 'ok' };
const store: ObjectStore = {
  writeStaging: host.writeStaging,
  verify: () => Promise.reject(new Error('Unexpected verify.')),
  seal: () => Promise.reject(new Error('Unexpected seal.')),
  deleteStaging: () => Promise.reject(new Error('Unexpected delete.')),
  putJson: () => Promise.reject(new Error('Unexpected put.')),
  readJson: () => Promise.reject(new Error('Unexpected read.')),
  readVerified: () => Promise.reject(new Error('Unexpected read.')),
  close: () => undefined,
};
const pool: Database = openDatabase(
  'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
);
const signal = new AbortController().signal;
const config = controllerConfig({ CONTROLLER_STATE_DIRECTORY: '/state' });
const capture = () => captureControllerAttempt(config, { pool, store, scope }, signal);

beforeEach(() => {
  vi.clearAllMocks();
  host.facts.clear();
  host.saved = [];
  host.calls = [];
  host.facts.set('launch-intent.json', { scope, operation: { name: 'pod' } });
  host.readCaptureOutcome.mockImplementation(() =>
    Promise.resolve({ scope, proof: freshProof(), result: { status: 'unknown' } }),
  );
  host.captureState.mockReturnValue(undefined);
  host.holdTrialFinalization.mockResolvedValue();
  host.planTrialCapture.mockResolvedValue();
  host.reserveTrialCaptureFile.mockImplementation((_pool, _scope, { index }) =>
    Promise.resolve(file(index)),
  );
  host.finishTrialCaptureFile.mockResolvedValue();
  host.writeStaging.mockImplementation((input) => Promise.resolve(input));
  host.reserveTrialCaptureVerification.mockResolvedValue({
    work: 'work',
    state: { completed: ['done'] },
    transfer: { id: 'verify-token' },
  });
  host.verifyTrialCapture.mockImplementation(() => {
    host.calls.push('verify');
    return Promise.resolve({ reference: 'ref', outcome: 'ok' });
  });
  host.finishTrialCaptureVerification.mockImplementation(() => {
    host.calls.push('finish verification');
    return Promise.resolve();
  });
  host.applyTrialCapture.mockImplementation(() => {
    host.calls.push('apply');
    return Promise.resolve('applied');
  });
});

afterAll(async () => {
  await pool.$client.end();
});

test('uploads every file, verifies once and acknowledges the verified capture', async () => {
  await expect(capture()).resolves.toBe('applied');
  expect(host.kubernetesControl).not.toHaveBeenCalled();
  expect(host.holdTrialFinalization).not.toHaveBeenCalled();
  expect(host.writeStaging.mock.calls).toStrictEqual(
    [0, 1].map((index) => [
      {
        bucket: config.S3_BUCKET,
        key: JSON.stringify([manifest, hash, { index, transfer_id: `transfer-${String(index)}` }]),
        bytes: 3,
        sha256: 'a'.repeat(64),
      },
      'stream',
      signal,
    ]),
  );
  // toStrictEqual compares signals by shape; cancellation needs this exact one.
  expect(host.writeStaging.mock.calls.map((call) => call[2] === signal)).toStrictEqual([
    true,
    true,
  ]);
  expect(host.finishTrialCaptureFile.mock.calls).toStrictEqual([
    [pool, scope, { hash, index: 0, token: 'transfer-0', success: true }],
    [pool, scope, { hash, index: 1, token: 'transfer-1', success: true }],
  ]);
  expect(host.verifyTrialCapture.mock.calls).toStrictEqual([
    [
      {
        store,
        bucket: config.S3_BUCKET,
        manifest,
        work: 'work',
        hash,
        uploaded: ['done'],
        signal,
      },
    ],
  ]);
  expect(host.finishTrialCaptureVerification).toHaveBeenCalledWith(pool, scope, {
    hash,
    token: 'verify-token',
    reference: 'ref',
    outcome: 'ok',
  });
  expect(host.calls).toStrictEqual([
    'verify',
    'save capture-verified.json',
    'finish verification',
    'apply',
    'save capture-acknowledged.json',
  ]);
  expect(host.facts.get('capture-acknowledged.json')).toStrictEqual(verified);
});

test('stops reserving files once the controller is cancelled', async () => {
  const controller = new AbortController();
  host.reserveTrialCaptureFile.mockImplementation(() => {
    controller.abort();
    return Promise.resolve(file(0));
  });
  await expect(
    captureControllerAttempt(config, { pool, store, scope }, controller.signal),
  ).rejects.toThrow('This operation was aborted');
  expect(host.reserveTrialCaptureFile).toHaveBeenCalledOnce();
  expect(host.reserveTrialCaptureVerification).not.toHaveBeenCalled();
});

test.each([
  ['launch intent', () => host.facts.set('launch-intent.json', { scope: otherScope })],
  [
    'stop outcome',
    () =>
      host.readCaptureOutcome.mockResolvedValue({
        scope: otherScope,
        proof: freshProof(),
        result: { status: 'failed' },
      }),
  ],
])('refuses stop evidence whose %s belongs to another attempt', async (_name, seed) => {
  seed();
  await expect(capture()).rejects.toThrow('Capture stop evidence belongs to another attempt.');
  expect(host.planTrialCapture).not.toHaveBeenCalled();
});

test('asks Kubernetes for a new stop proof when the retained one is stale', async () => {
  const stale = { ...freshProof(), observed_at: '2026-01-01T00:00:00.000Z' };
  const renewed = {
    identity,
    node_runtime_absent: true as const,
    observed_at: new Date().toISOString(),
  };
  host.readCaptureOutcome.mockResolvedValue({ scope, proof: stale, result: { status: 'failed' } });
  host.kubernetesControl.mockResolvedValue(renewed);
  await capture();
  expect(host.kubernetesControl).toHaveBeenCalledWith(config, {
    name: 'pod',
    operation: 'stop',
    identity,
  });
  expect(host.planTrialCapture).toHaveBeenCalledWith(pool, scope, {
    manifest,
    stop: kubernetesProofRecord(renewed),
  });
});

test.each([
  ['unknown', true],
  ['failed', false],
])('holds a reserved capture with a %s result before planning', async (status, unknown) => {
  const proof = freshProof();
  host.readCaptureOutcome.mockResolvedValue({ scope, proof, result: { status } });
  host.captureState.mockReturnValue('reserved');
  host.planTrialCapture.mockImplementation(() => {
    expect(host.holdTrialFinalization).toHaveBeenCalledWith(pool, scope, {
      proof,
      uncertain: unknown,
    });
    return Promise.resolve();
  });
  await capture();
  expect(host.planTrialCapture).toHaveBeenCalledOnce();
});

test('skips files another owner holds and records a failed upload before rethrowing', async () => {
  host.reserveTrialCaptureFile.mockImplementation((_pool, _scope, { index }) =>
    Promise.resolve(index === 0 ? null : file(1)),
  );
  host.writeStaging.mockRejectedValue(new Error('upload failed'));
  await expect(capture()).rejects.toThrow('upload failed');
  expect(host.writeStaging).toHaveBeenCalledOnce();
  expect(host.finishTrialCaptureFile.mock.calls).toStrictEqual([
    [pool, scope, { hash, index: 1, token: 'transfer-1', success: false }],
  ]);
  expect(host.reserveTrialCaptureVerification).not.toHaveBeenCalled();
});

test('finishes a retained verification without verifying again', async () => {
  host.facts.set('capture-verified.json', { ...verified, token: 'retained-token' });
  await capture();
  expect(host.reserveTrialCaptureVerification).not.toHaveBeenCalled();
  expect(host.verifyTrialCapture).not.toHaveBeenCalled();
  expect(host.finishTrialCaptureVerification).toHaveBeenCalledWith(pool, scope, {
    hash,
    token: 'retained-token',
    reference: 'ref',
    outcome: 'ok',
  });
});

test.each([
  ['hash', { ...verified, sha256: 'd'.repeat(64) }],
  ['scope', { ...verified, scope: otherScope }],
])('refuses a retained verification with another %s', async (_name, retained) => {
  host.facts.set('capture-verified.json', retained);
  await expect(capture()).rejects.toThrow(
    'Retained capture verification belongs to another scope.',
  );
  expect(host.finishTrialCaptureVerification).not.toHaveBeenCalled();
  expect(host.applyTrialCapture).not.toHaveBeenCalled();
});

test('applies without verifying when another owner holds the verification', async () => {
  host.reserveTrialCaptureVerification.mockResolvedValue(null);
  await expect(capture()).rejects.toThrow('Missing fixture fact capture-verified.json.');
  expect(host.verifyTrialCapture).not.toHaveBeenCalled();
  expect(host.finishTrialCaptureVerification).not.toHaveBeenCalled();
  expect(host.applyTrialCapture).toHaveBeenCalledWith(pool, scope, hash);
});

test('keeps a matching acknowledgement and refuses a changed one', async () => {
  host.facts.set('capture-verified.json', verified);
  host.facts.set('capture-acknowledged.json', verified);
  await expect(capture()).resolves.toBe('applied');
  expect(host.saved).toStrictEqual([]);
  host.facts.set('capture-acknowledged.json', { ...verified, reference: 'other' });
  await expect(capture()).rejects.toThrow('Capture acknowledgement changed after publication.');
});
