import { mkdtemp, rm } from 'node:fs/promises';
import { controllerConfig } from '../config.fixture.ts';
import { afterAll, afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { openDatabase, type Database } from '../../../../database/connection.ts';
import type { ObjectStore } from '@malm/object-storage';
import { resumeControllerRelease } from './release.ts';

const host = vi.hoisted(
  (): {
    order: string[];
    readTrialReleaseReceipt: Mock<(...args: unknown[]) => Promise<unknown>>;
    acknowledgeTrialReleaseReceipt: Mock<(...args: unknown[]) => Promise<void>>;
    observeAfterRelease: Mock<(...args: unknown[]) => Promise<unknown>>;
    optionalControllerFact: Mock<(...args: unknown[]) => Promise<unknown>>;
    readControllerFact: Mock<(...args: unknown[]) => Promise<unknown>>;
    saveControllerFact: Mock<(path: string, value: object) => Promise<void>>;
  } => ({
    order: [],
    readTrialReleaseReceipt: vi.fn(),
    acknowledgeTrialReleaseReceipt: vi.fn(),
    observeAfterRelease: vi.fn(),
    optionalControllerFact: vi.fn(),
    readControllerFact: vi.fn(),
    saveControllerFact: vi.fn(),
  }),
);

vi.mock('../state.ts', () => ({
  optionalControllerFact: host.optionalControllerFact,
  readControllerFact: host.readControllerFact,
  saveControllerFact: host.saveControllerFact,
}));
vi.mock('../observation-lifecycle.ts', () => ({ observeAfterRelease: host.observeAfterRelease }));
vi.mock('./receipts.ts', () => ({
  readTrialReleaseReceipt: host.readTrialReleaseReceipt,
  acknowledgeTrialReleaseReceipt: host.acknowledgeTrialReleaseReceipt,
}));

const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
const proof = {
  identity: {
    namespace: 'malm-trials',
    name: 'trial-' + 'f'.repeat(32),
    uid: 'pod',
    disk_uid: 'disk',
  },
  acknowledgement_sha256: 'e'.repeat(64),
  workspace_absent: true,
  observed_at: new Date().toISOString(),
};
const released = {
  capture: {
    protocol: 'trial_capture_state_v1',
    state: 'applied',
    reserved_bytes: 0,
    reserved_operations: 0,
    manifest: {
      release_hash: 'a'.repeat(64),
      config_sha256: 'd'.repeat(64),
      input_sha256: 'c'.repeat(64),
    },
    sha256: 'e'.repeat(64),
    completed: [],
    active: null,
    verified: null,
    stop_proof: {
      identity: proof.identity,
      node_runtime_absent: true,
      observed_at: proof.observed_at,
    },
    release_proof: proof,
    release_receipt_pending: true,
  },
  proof,
  status: 'completed',
};
const store: ObjectStore = {
  writeStaging: () => Promise.reject(new Error('Unexpected staging write.')),
  verify: () => Promise.reject(new Error('Unexpected verify.')),
  seal: () => Promise.reject(new Error('Unexpected seal.')),
  deleteStaging: () => Promise.resolve(),
  putJson: () => Promise.reject(new Error('Unexpected put.')),
  readJson: () => Promise.reject(new Error('Unexpected read.')),
  readVerified: () => Promise.reject(new Error('Unexpected read.')),
  close: () => undefined,
};
const pool: Database = openDatabase(
  'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
);

let stateDirectory: string;
const configFor = (directory: string) =>
  controllerConfig({ CONTROLLER_STATE_DIRECTORY: directory });
let config: ReturnType<typeof configFor>;

const resume = () =>
  resumeControllerRelease(config, { pool, store, scope }, new AbortController().signal);

beforeEach(async () => {
  vi.clearAllMocks();
  host.order = [];
  stateDirectory = await mkdtemp('/tmp/malm-release-obs-');
  config = configFor(stateDirectory);
  host.optionalControllerFact.mockResolvedValue(null);
  host.readTrialReleaseReceipt.mockImplementation(() => {
    host.order.push('read');
    return Promise.resolve({ ...released, capture: { ...released.capture } });
  });
  host.observeAfterRelease.mockImplementation(() => {
    host.order.push('observe');
    return Promise.resolve(null);
  });
  host.acknowledgeTrialReleaseReceipt.mockImplementation(() => {
    host.order.push('ack');
    return Promise.resolve();
  });
  host.saveControllerFact.mockImplementation((path) => {
    host.order.push('fact:' + String(path.split('/').at(-1)));
    return Promise.resolve();
  });
});

afterEach(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

afterAll(async () => {
  await pool.$client.end();
});

test('the final observation runs after the release read and before the only acknowledgement', async () => {
  await resume();

  expect(host.order).toStrictEqual([
    'read',
    'fact:disk-released.json',
    'fact:capture-released.json',
    'observe',
    'ack',
  ]);
  expect(host.acknowledgeTrialReleaseReceipt).toHaveBeenCalledTimes(1);
  expect(host.observeAfterRelease.mock.calls[0]?.slice(0, 3)).toStrictEqual([
    config,
    pool,
    expect.objectContaining({ scope }),
  ]);
});

test('an already acknowledged release skips the final read and still acknowledges once', async () => {
  host.readTrialReleaseReceipt.mockImplementation(() => {
    host.order.push('read');
    return Promise.resolve({
      ...released,
      capture: { ...released.capture, release_receipt_pending: false },
    });
  });

  await resume();

  expect(host.order).toStrictEqual([
    'read',
    'fact:disk-released.json',
    'fact:capture-released.json',
    'ack',
  ]);
  expect(host.observeAfterRelease).not.toHaveBeenCalled();
  expect(host.acknowledgeTrialReleaseReceipt).toHaveBeenCalledTimes(1);
});

test('an unresolved final observation leaves the acknowledgement pending', async () => {
  host.observeAfterRelease.mockImplementation(() => {
    host.order.push('observe');
    return Promise.reject(new Error('LINEAR_OBSERVATION_UNRESOLVED: fixture'));
  });

  await expect(resume()).rejects.toThrow('LINEAR_OBSERVATION_UNRESOLVED');
  expect(host.order).toStrictEqual([
    'read',
    'fact:disk-released.json',
    'fact:capture-released.json',
    'observe',
  ]);
  expect(host.acknowledgeTrialReleaseReceipt).not.toHaveBeenCalled();
});

test('an incomplete release is not read, observed or acknowledged', async () => {
  host.readTrialReleaseReceipt.mockResolvedValue(null);
  host.order = [];

  expect(await resume()).toBeNull();
  expect(host.order).toStrictEqual([]);
  expect(host.observeAfterRelease).not.toHaveBeenCalled();
  expect(host.acknowledgeTrialReleaseReceipt).not.toHaveBeenCalled();
});
