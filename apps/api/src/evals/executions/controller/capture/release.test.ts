import { mkdtemp, rm } from 'node:fs/promises';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ObjectStore } from '@malm/object-storage';
import { openDatabase, type Database } from '../../../../database/connection.ts';
import { controllerConfig } from '../config.fixture.ts';
import { computeName } from '../runtime/compute-placement.ts';
import { releaseControllerCapture, resumeControllerRelease } from './release.ts';
import { kubernetesProofRecord, kubernetesSandboxRecord } from '../sandbox/kubernetes.ts';

const host = vi.hoisted(() => ({
  facts: new Map<string, unknown>(),
  saved: new Array<string>(),
  readTrialReleaseReceipt: vi.fn<() => Promise<unknown>>(),
  acknowledgeTrialReleaseReceipt: vi.fn<() => Promise<void>>(),
  readAcknowledgedTrialCapture: vi.fn<() => Promise<unknown>>(),
  releaseCapturedTrial: vi.fn<() => Promise<unknown>>(),
  kubernetesControl: vi.fn<() => Promise<unknown>>(),
  releaseSettledComputeGroup: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  deleteStaging: vi.fn<(target: { bucket: string; key: string }) => Promise<void>>(),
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
      host.facts.set(name(path), value);
      return Promise.resolve();
    },
  };
});
vi.mock('./receipts.ts', () => ({
  readTrialReleaseReceipt: host.readTrialReleaseReceipt,
  acknowledgeTrialReleaseReceipt: host.acknowledgeTrialReleaseReceipt,
}));
vi.mock('./plans-release.ts', () => ({
  readAcknowledgedTrialCapture: host.readAcknowledgedTrialCapture,
  releaseCapturedTrial: host.releaseCapturedTrial,
}));
vi.mock('../control.ts', () => ({ kubernetesControl: host.kubernetesControl }));
vi.mock('../runtime/compute-lifecycle.ts', () => ({
  releaseSettledComputeGroup: host.releaseSettledComputeGroup,
}));
vi.mock('../release.ts', () => ({ retainedControllerRuntime: (config: unknown) => config }));
vi.mock('../observation-lifecycle.ts', () => ({ observeAfterRelease: () => Promise.resolve() }));

const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
const wire = {
  identity: {
    namespace: 'malm-trials',
    name: 'trial-' + 'f'.repeat(32),
    uid: 'pod',
    disk_uid: 'disk',
  },
  acknowledgement_sha256: 'e'.repeat(64),
  workspace_absent: true as const,
  observed_at: '2026-01-01T00:00:00.000Z',
};
const proof = kubernetesProofRecord(wire);
const sandbox = kubernetesSandboxRecord(wire.identity, scope.request_id);
const capture = {
  manifest: {
    org_id: scope.org_id,
    evaluation_id: '50000000-0000-4000-8000-000000000001',
    execution_id: scope.execution_id,
    trial_id: scope.trial_id,
    attempt: scope.attempt,
  },
  sha256: 'e'.repeat(64),
  completed: [
    { index: 0, transfer_id: 'transfer-a' },
    { index: 1, transfer_id: 'transfer-b' },
  ],
  active: null,
  release_receipt_pending: true,
};
const store: ObjectStore = {
  writeStaging: () => Promise.reject(new Error('Unexpected staging write.')),
  verify: () => Promise.reject(new Error('Unexpected verify.')),
  seal: () => Promise.reject(new Error('Unexpected seal.')),
  deleteStaging: host.deleteStaging,
  putJson: () => Promise.reject(new Error('Unexpected put.')),
  readJson: () => Promise.reject(new Error('Unexpected read.')),
  readVerified: () => Promise.reject(new Error('Unexpected read.')),
  close: () => undefined,
};
const pool: Database = openDatabase(
  'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
);
const signal = new AbortController().signal;

let stateDirectory: string;
let config: ReturnType<typeof controllerConfig>;
const receipt = (changes: object = {}) => ({
  capture: { ...capture, ...changes },
  proof,
  sandbox,
  acknowledgementSha256: wire.acknowledgement_sha256,
  status: 'completed',
});
const resume = () => resumeControllerRelease(config, { pool, store, scope }, signal);
const release = () => releaseControllerCapture(config, { pool, store, scope }, signal);

beforeEach(async () => {
  vi.clearAllMocks();
  host.facts.clear();
  host.saved = [];
  stateDirectory = await mkdtemp('/tmp/malm-release-');
  config = controllerConfig({ CONTROLLER_STATE_DIRECTORY: stateDirectory });
  host.readTrialReleaseReceipt.mockImplementation(() => Promise.resolve(receipt()));
  host.acknowledgeTrialReleaseReceipt.mockResolvedValue();
  host.readAcknowledgedTrialCapture.mockResolvedValue({
    sandbox,
    capture: { sha256: wire.acknowledgement_sha256 },
  });
  host.kubernetesControl.mockResolvedValue(wire);
  host.releaseCapturedTrial.mockResolvedValue(null);
  host.releaseSettledComputeGroup.mockResolvedValue(null);
  host.deleteStaging.mockResolvedValue();
  host.facts.set('launch-intent.json', { scope, operation: {} });
});

afterEach(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

afterAll(async () => {
  await pool.$client.end();
});

test('a resume keeps retained release facts that match the committed release', async () => {
  host.facts.set('disk-released.json', proof);
  host.facts.set('capture-released.json', { scope, proof, status: 'completed' });

  expect(await resume()).toStrictEqual({
    capture: { ...capture, release_receipt_pending: false },
    status: 'completed',
  });
  expect(host.saved).toStrictEqual([]);
  expect(host.acknowledgeTrialReleaseReceipt).toHaveBeenCalledTimes(1);
});

test('a retained disk proof that differs from the committed release stops the resume', async () => {
  host.facts.set(
    'disk-released.json',
    kubernetesProofRecord({ ...wire, acknowledgement_sha256: 'f'.repeat(64) }),
  );

  await expect(resume()).rejects.toThrow(
    'Retained disk release differs from its committed identity.',
  );
  expect(host.acknowledgeTrialReleaseReceipt).not.toHaveBeenCalled();
});

test('a retained release receipt for another attempt stops the resume', async () => {
  host.facts.set('capture-released.json', {
    scope: { ...scope, attempt: 2 },
    proof,
    status: 'completed',
  });

  await expect(resume()).rejects.toThrow(
    'Retained release receipt differs from its committed proof.',
  );
  expect(host.acknowledgeTrialReleaseReceipt).not.toHaveBeenCalled();
});

test('a resume releases the compute group its original runtime requested', async () => {
  const compute_name = computeName(config, scope);
  host.facts.set('runtime-requested.json', { compute_name });
  host.facts.set('placement.json', { name: compute_name });

  await resume();

  expect(host.releaseSettledComputeGroup.mock.calls).toStrictEqual([
    [config, pool, { allocation: { name: compute_name }, scopes: [scope] }],
  ]);
});

test('a runtime that names another compute group stops the resume', async () => {
  host.facts.set('runtime-requested.json', { compute_name: 'runtime-' + '0'.repeat(32) });

  await expect(resume()).rejects.toThrow('Release differs from its original compute scope.');
  expect(host.releaseSettledComputeGroup).not.toHaveBeenCalled();
  expect(host.acknowledgeTrialReleaseReceipt).not.toHaveBeenCalled();
});

test('staging cleanup deletes every completed transfer before the acknowledgement', async () => {
  config = controllerConfig({
    CONTROLLER_STATE_DIRECTORY: stateDirectory,
    CONTROLLER_TRIAL_STAGING_CLEANUP: '1',
  });

  await resume();

  expect(
    host.deleteStaging.mock.calls.map(([target]) => [
      target.bucket,
      target.key.split('/').slice(-2).join('/'),
    ]),
  ).toStrictEqual([
    ['test', '0/transfer-a'],
    ['test', '1/transfer-b'],
  ]);
  expect(host.deleteStaging.mock.invocationCallOrder.at(-1)).toBeLessThan(
    host.acknowledgeTrialReleaseReceipt.mock.invocationCallOrder[0] ?? 0,
  );
});

test('staging cleanup refuses a capture that is still open', async () => {
  config = controllerConfig({
    CONTROLLER_STATE_DIRECTORY: stateDirectory,
    CONTROLLER_TRIAL_STAGING_CLEANUP: '1',
  });
  host.readTrialReleaseReceipt.mockResolvedValue(receipt({ active: { index: 2 } }));

  await expect(resume()).rejects.toThrow(
    'Staging cleanup requires a closed, acknowledged capture.',
  );
  expect(host.deleteStaging).not.toHaveBeenCalled();
  expect(host.acknowledgeTrialReleaseReceipt).not.toHaveBeenCalled();
});

test('a release refuses a launch record from another attempt', async () => {
  host.facts.set('launch-intent.json', { scope: { ...scope, attempt: 2 }, operation: {} });

  await expect(release()).rejects.toThrow(
    'Workspace release lacks its original capture authority.',
  );
  expect(host.kubernetesControl).not.toHaveBeenCalled();
});

test('a release refuses a retained disk proof with another acknowledgement', async () => {
  host.facts.set(
    'disk-released.json',
    kubernetesProofRecord({ ...wire, acknowledgement_sha256: 'f'.repeat(64) }),
  );

  await expect(release()).rejects.toThrow('Workspace release identity changed.');
  expect(host.releaseCapturedTrial).not.toHaveBeenCalled();
});

test('a release whose commit fails returns the release another run committed', async () => {
  let savedBeforeCommit: string[] = [];
  host.releaseCapturedTrial.mockImplementation(() => {
    savedBeforeCommit = [...host.saved];
    return Promise.reject(new Error('Commit conflict.'));
  });

  expect(await release()).toStrictEqual({
    capture: { ...capture, release_receipt_pending: false },
    status: 'completed',
  });
  expect(savedBeforeCommit).toStrictEqual(['disk-released.json']);
  expect(host.acknowledgeTrialReleaseReceipt).toHaveBeenCalledTimes(1);
});

test('a failed commit with no committed release keeps its error', async () => {
  host.releaseCapturedTrial.mockRejectedValue(new Error('Commit conflict.'));
  host.readTrialReleaseReceipt.mockResolvedValue(null);

  await expect(release()).rejects.toThrow('Commit conflict.');
  expect(host.acknowledgeTrialReleaseReceipt).not.toHaveBeenCalled();
});

test('a release whose commit cannot be read back fails', async () => {
  host.readTrialReleaseReceipt.mockResolvedValue(null);

  await expect(release()).rejects.toThrow('Release acknowledgement was not committed.');
  expect(host.releaseCapturedTrial).toHaveBeenCalledTimes(1);
});
