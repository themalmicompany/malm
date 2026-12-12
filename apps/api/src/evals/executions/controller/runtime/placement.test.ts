import { afterAll, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { randomUUID } from 'node:crypto';
import { openDatabase, type Database } from '../../../../database/connection.ts';
import { executionControllerConfigSchema } from '../config.schema.ts';
import type * as controlModule from '../control.ts';
import { placeControllerTrial } from './placement.ts';

const host = vi.hoisted(
  (): {
    order: string[];
    kubernetesControl: Mock<(config: unknown, request: { operation: string }) => Promise<unknown>>;
    saveControllerFact: Mock<(path: string, value: object) => Promise<void>>;
    observeBeforeLaunch: Mock<(...args: unknown[]) => Promise<unknown>>;
    pinTrialLaunch: Mock<(...args: unknown[]) => Promise<unknown>>;
    recordTrialSandbox: Mock<(...args: unknown[]) => Promise<unknown>>;
    grantTrialStart: Mock<(...args: unknown[]) => Promise<unknown>>;
  } => ({
    order: [],
    kubernetesControl: vi.fn(),
    saveControllerFact: vi.fn(),
    observeBeforeLaunch: vi.fn(),
    pinTrialLaunch: vi.fn(),
    recordTrialSandbox: vi.fn(),
    grantTrialStart: vi.fn(),
  }),
);

vi.mock('../control.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof controlModule>()),
  kubernetesControl: host.kubernetesControl,
}));
vi.mock('../state.ts', () => ({ saveControllerFact: host.saveControllerFact }));
vi.mock('../observation-lifecycle.ts', () => ({
  observeBeforeLaunch: host.observeBeforeLaunch,
}));
vi.mock('./compute-access.ts', () => ({ grantComputeTrialAccess: vi.fn() }));
vi.mock('../ownership.ts', () => ({
  pinTrialLaunch: host.pinTrialLaunch,
  recordTrialSandbox: host.recordTrialSandbox,
  grantTrialStart: host.grantTrialStart,
}));

const artifact = 'a'.repeat(64);
const contextId = randomUUID();
const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
const environment = {
  kubeconfig: '/private/child-kubeconfig',
  namespace: 'malm-trials',
  image: 'registry.example/malm/eval/trial@sha256:' + 'b'.repeat(64),
  apparmor: 'required' as const,
};
const identity = {
  namespace: environment.namespace,
  name: 'trial-' + contextId.replaceAll('-', ''),
  uid: 'pod-uid',
  disk_uid: 'disk-uid',
  volume_uid: 'volume-uid',
  node_name: 'node',
  node_uid: 'node-uid',
};

const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: artifact,
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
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
const pool: Database = openDatabase(
  'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
);

const place = (signal = new AbortController().signal) =>
  placeControllerTrial({
    config,
    pool,
    scope,
    root: '/var/lib/malm-controller/runs/attempt',
    contextId,
    environment,
    signal,
    waitForPlacement: () => Promise.resolve(),
  });

beforeEach(() => {
  vi.clearAllMocks();
  host.order = [];
  host.kubernetesControl.mockImplementation((_config, request) => {
    host.order.push(request.operation);
    if (request.operation === 'plan') {
      return Promise.resolve({ pod: {}, disk_mib: 1024, egress: [], allow_fixture: false });
    }
    return Promise.resolve({ state: 'ready', identity, phase: 'Running', image_ids: [] });
  });
  host.saveControllerFact.mockImplementation((path) => {
    host.order.push('fact:' + String(path.split('/').at(-1)));
    return Promise.resolve();
  });
  host.pinTrialLaunch.mockImplementation(() => {
    host.order.push('pin');
    return Promise.resolve({});
  });
  host.recordTrialSandbox.mockImplementation(() => {
    host.order.push('pod');
    return Promise.resolve(identity);
  });
  host.grantTrialStart.mockImplementation(() => {
    host.order.push('grant');
    return Promise.resolve(identity);
  });
  host.observeBeforeLaunch.mockImplementation(() => {
    host.order.push('observe');
    return Promise.resolve(null);
  });
});

afterAll(async () => {
  await pool.$client.end();
});

test('the baseline observation runs after the launch pin and before any create or grant', async () => {
  await place();

  expect(host.order).toStrictEqual([
    'plan',
    'fact:launch-intent.json',
    'pin',
    'observe',
    'fact:placement-requested.json',
    'place',
    'pod',
    'grant',
  ]);
});

test('a failed baseline issues no placement request, create or start grant', async () => {
  host.observeBeforeLaunch.mockImplementation(() => {
    host.order.push('observe');
    return Promise.reject(new Error('LINEAR_OBSERVATION_UNRESOLVED: fixture'));
  });

  await expect(place()).rejects.toThrow('LINEAR_OBSERVATION_UNRESOLVED');
  expect(host.order).toStrictEqual(['plan', 'fact:launch-intent.json', 'pin', 'observe']);
  expect(host.kubernetesControl.mock.calls.map(([, request]) => request.operation)).toStrictEqual([
    'plan',
  ]);
  expect(host.grantTrialStart).not.toHaveBeenCalled();
});
