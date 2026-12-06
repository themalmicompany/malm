import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, test, vi, type Mock } from 'vitest';
import { openDatabase, type Database } from '../../../database/connection.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
  mtestEvalConfigSchema,
  linearObservationReceiptSchema,
  linearObservationRequestSchema,
  linearObservationUnresolvedSchema,
  type LinearObservationRequest,
} from '@malm/eval-contracts';
import type * as ObservationCredentialModule from './observation-credential.ts';
import { connectionCipher } from '../../../connections/encryption.ts';
import { executionControllerConfigSchema } from './config.schema.ts';
import {
  observationPlanFor,
  observeAfterRelease,
  observeBeforeLaunch,
} from './observation-lifecycle.ts';
import {
  observationAbortedPath,
  observationExitPath,
  observationReceiptPath,
  observationRequestPath,
  observationUnresolvedPath,
  saveLinearObservationReceipt,
} from './observation.ts';

const store = vi.hoisted(() => ({ facts: new Map<string, string>() }));
const credentialHost = vi.hoisted(() => ({ readObservationConnection: vi.fn() }));
const host = vi.hoisted(
  (): {
    readControllerWork: Mock<(...args: unknown[]) => Promise<unknown>>;
    readReleasedControllerWork: Mock<(...args: unknown[]) => Promise<unknown>>;
    pinnedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
    retainedControllerRuntime: Mock<(...args: unknown[]) => Promise<unknown>>;
    runBoundedChild: Mock<
      (
        config: unknown,
        input: { invocation: { issue_id: string } },
      ) => Promise<{ code: number | null; stdout: string; stderr: string }>
    >;
    resolvePublicDestination: Mock<(...args: unknown[]) => Promise<unknown>>;
  } => ({
    readControllerWork: vi.fn(),
    readReleasedControllerWork: vi.fn(),
    pinnedControllerRuntime: vi.fn(),
    retainedControllerRuntime: vi.fn(),
    runBoundedChild: vi.fn(),
    resolvePublicDestination: vi.fn(),
  }),
);

vi.mock('./state.ts', () => ({
  saveControllerFact: (path: string, value: object) => {
    const text = JSON.stringify(value);
    const existing = store.facts.get(path);
    if (existing !== undefined && existing !== text) {
      throw new Error('Controller fact conflicts with its original durable value.');
    }
    store.facts.set(path, text);
    return Promise.resolve();
  },
  readControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = store.facts.get(path);
    if (text === undefined) {
      return Promise.reject(new Error('No controller fact was stored at that path.'));
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
  optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) => {
    const text = store.facts.get(path);
    if (text === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(schema.parse(JSON.parse(text)));
  },
}));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof FileSystem>()),
  readdir: (path: string) =>
    Promise.resolve(
      [...store.facts.keys()]
        .filter((entry) => entry.startsWith(path + '/'))
        .map((entry) => entry.slice(path.length + 1))
        .filter((entry) => !entry.includes('/')),
    ),
}));
vi.mock('./release.ts', () => ({
  pinnedControllerRuntime: host.pinnedControllerRuntime,
  retainedControllerRuntime: host.retainedControllerRuntime,
}));
vi.mock('./runtime/child.ts', () => ({ runBoundedChild: host.runBoundedChild }));
vi.mock('@malm/http-client/public-destination', () => ({
  resolvePublicDestination: host.resolvePublicDestination,
}));
vi.mock('./observation-credential.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ObservationCredentialModule>()),
  readObservationConnection: credentialHost.readObservationConnection,
}));
vi.mock('./work.ts', () => ({
  readControllerWork: host.readControllerWork,
  readReleasedControllerWork: host.readReleasedControllerWork,
}));

const token = 'fixture-linear-read-token-0123456789';
const source = 'c'.repeat(64);
const artifact = 'a'.repeat(64);
const captureSha = 'e'.repeat(64);
const address = '1.1.1.1';
const issue = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const otherIssue = '08b9022e-c2a9-4777-9673-02fd3179ca58';
const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
const connectionId = '70000000-0000-4000-8000-000000000001';
const connectionName = 'mtest-linear-read';
const readConnection = {
  kind: 'connection',
  name: connectionName,
  field: 'read_token',
  id: connectionId,
  revision: 1,
};
const cipher = connectionCipher({ active: 'test', keys: { test: 'ab'.repeat(32) } });
const connectionRow = (overrides: { status?: string; org_id?: string } = {}) => {
  const orgId = overrides.org_id ?? scope.org_id;
  return {
    org_id: orgId,
    id: connectionId,
    revision: 1,
    name: connectionName,
    auth: { type: 'static' as const, fields: ['read_token'] },
    destinations: ['https://api.linear.app'],
    status: overrides.status ?? 'active',
    operation_id: randomUUID(),
    encrypted_token: cipher.encrypt(
      JSON.stringify({ values: { read_token: token }, history: [] }),
      orgId,
      connectionId,
      1,
    ).encrypted_token,
    key_id: 'test',
    check_status: 'not_checked',
    checked_at: null,
    created_at: new Date(),
  };
};
const podIdentity = {
  namespace: 'malm-trials',
  name: 'trial-' + 'f'.repeat(32),
  uid: 'pod-uid',
  disk_uid: 'disk-uid',
};
const observedIssue = {
  id: issue,
  identifier: 'MTEST-1',
  title: 'Synthetic MTEST-1',
  description: 'Synthetic guarded MTEST verification issue.',
  priority: 2,
  archivedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  state: { id: '11111111-1111-4111-8111-111111111111', name: 'In Progress', type: 'started' },
  assignee: null,
  team: { id: MTEST_TEAM.id, key: MTEST_TEAM.key },
  project: { id: MTEST_PROJECT.id, name: MTEST_PROJECT.name },
  labels: [],
};

const configFor = (observation = true) =>
  mtestEvalConfigSchema.parse({
    name: 'MTEST update',
    evaluation_id: 'mtest-update',
    company: {
      id: 'malm',
      name: 'Malm',
      logo_url: 'https://example.com/logo.svg',
      product: { id: 'mtest', name: 'MTEST' },
    },
    source: { kind: 'local', path: 'example' },
    interface: { kind: 'cli', command: 'example' },
    env: { EXAMPLE_API_KEY: { kind: 'env', from_env: 'EXAMPLE_API_KEY' } },
    agents: [
      {
        kind: 'codex',
        model: 'gpt-5.5',
        auth: { kind: 'api-key', key_env: 'EXAMPLE_API_KEY' },
      },
    ],
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'update',
        prompt: 'Update MTEST-1.',
        requirements: [
          {
            id: 'help',
            kind: 'cli',
            match: { any_of: [{ prefix: ['example', '--help'] }] },
            expect: { exit_code: 0 },
          },
        ],
        ...(observation
          ? {
              observation: {
                kind: 'linear_mtest_update',
                read_connection: readConnection,
                allocations: [{ agent_index: 0, repetition: 1, issue_id: issue }],
              },
            }
          : {}),
      },
    ],
  });

const frozenConfig = configFor();
const configSha = canonicalJson(toJsonValue(frozenConfig)).hash;

const baseConfig = executionControllerConfigSchema.parse({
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
let config = baseConfig;

const replyFor = (observed_at = new Date().toISOString(), issueId = issue) => ({
  protocol: 'linear_mtest_snapshot_v1',
  query_version: MTEST_LINEAR_QUERY_VERSION,
  document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
  observed_at,
  issue: { ...observedIssue, id: issueId },
});

const workFor = (frozen = frozenConfig) => ({
  evaluation_id: scope.execution_id,
  input_manifest: { key: 'inputs/fixture', sha256: source, bytes: 100, revision: 1 },
  prepared_image: null,
  config: frozen,
  candidate: {},
  resources: {},
  attempt: {
    trial_id: scope.trial_id,
    scenario_id: 'update',
    coding_agent_index: 0,
    repetition: 1,
    attempt: 1,
    execution_id: scope.execution_id,
    status: 'queued' as const,
  },
});

const requestFor = (
  overrides: Partial<LinearObservationRequest> & {
    phase?: 'before' | 'after';
    generation?: 1 | 2;
  } = {},
) =>
  linearObservationRequestSchema.parse({
    protocol: 'linear_mtest_inspection_request_v2',
    phase: 'before',
    generation: 1,
    scope,
    identity: randomUUID(),
    issue_id: issue,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    ...overrides,
  });

const parseUnresolved = (text: string | undefined) => {
  const value: unknown = JSON.parse(text ?? '{}');
  return linearObservationUnresolvedSchema.parse(value);
};

const releaseFor = (
  overrides: {
    pending?: boolean;
    stopIdentity?: object;
    proofIdentity?: object;
    configSha?: string;
    stoppedAt?: string;
    releasedAt?: string;
  } = {},
) => {
  const stoppedAt = overrides.stoppedAt ?? new Date(Date.now() - 2000).toISOString();
  const releasedAt = overrides.releasedAt ?? new Date(Date.now() - 1000).toISOString();
  return {
    capture: {
      release_receipt_pending: overrides.pending ?? true,
      manifest: {
        release_hash: artifact,
        config_sha256: overrides.configSha ?? configSha,
        input_sha256: source,
      },
      sha256: captureSha,
      stop_proof: { identity: overrides.stopIdentity ?? podIdentity, observed_at: stoppedAt },
    },
    proof: {
      acknowledgement_sha256: captureSha,
      identity: overrides.proofIdentity ?? podIdentity,
      observed_at: releasedAt,
    },
    status: 'completed',
  };
};

let stateDirectory: string;
let attemptDirectory: string;
const pool: Database = openDatabase(
  'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
);
const before = () => new AbortController().signal;

beforeEach(async () => {
  vi.resetAllMocks();
  store.facts.clear();
  stateDirectory = await mkdtemp('/tmp/malm-obs-lifecycle-');
  attemptDirectory = join(stateDirectory, 'runs', scope.execution_id, scope.trial_id, '1');
  const keysFile = join(stateDirectory, 'connection-keys.json');
  await writeFile(keysFile, JSON.stringify({ active: 'test', keys: { test: 'ab'.repeat(32) } }), {
    mode: 0o600,
  });
  await chmod(keysFile, 0o600);
  config = { ...baseConfig, CONNECTION_KEYS_FILE: keysFile };
  credentialHost.readObservationConnection.mockResolvedValue({
    reference: readConnection,
    row: connectionRow(),
  });
  host.readControllerWork.mockResolvedValue(workFor());
  host.readReleasedControllerWork.mockResolvedValue(workFor());
  host.resolvePublicDestination.mockResolvedValue({ address, family: 4 });
  host.retainedControllerRuntime.mockResolvedValue(config);
  host.pinnedControllerRuntime.mockResolvedValue({
    runtime: config,
    manifest: {
      node: '22.23.5' as const,
      files: { 'dist/linear-inspector.js': { sha256: 'b'.repeat(64), bytes: 1 } },
    },
  });
  host.runBoundedChild.mockImplementation((_config, input) => {
    return Promise.resolve({
      code: 0,
      stdout: JSON.stringify(replyFor(new Date().toISOString(), input.invocation.issue_id)),
      stderr: '',
    });
  });
});

afterEach(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});

afterAll(async () => {
  await pool.$client.end();
});

test('the plan resolves one frozen issue per scenario, agent and repetition', () => {
  const frozen = configFor();

  expect(
    observationPlanFor(frozen, { scenario_id: 'update', coding_agent_index: 0, repetition: 1 }),
  ).toStrictEqual({ issue_id: issue });
  expect(
    observationPlanFor(frozen, { scenario_id: 'other', coding_agent_index: 0, repetition: 1 }),
  ).toBeUndefined();
  expect(
    observationPlanFor(configFor(false), {
      scenario_id: 'update',
      coding_agent_index: 0,
      repetition: 1,
    }),
  ).toBeUndefined();
  expect(() =>
    observationPlanFor(frozen, { scenario_id: 'update', coding_agent_index: 1, repetition: 1 }),
  ).toThrow('no frozen MTEST observation allocation');
});

test('a scenario without the block stays inert: no read, no fact, no child', async () => {
  host.readControllerWork.mockResolvedValue(workFor(configFor(false)));

  expect(await observeBeforeLaunch(config, pool, scope, attemptDirectory, before())).toBe(null);
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(host.resolvePublicDestination).not.toHaveBeenCalled();
  expect(store.facts.size).toBe(0);
});

test('the baseline reuses frozen work already held by the placement path', async () => {
  const first = await observeBeforeLaunch(
    config,
    pool,
    scope,
    attemptDirectory,
    before(),
    workFor(),
  );

  expect(first).toMatchObject({ phase: 'before', generation: 1, issue_id: issue });
  expect(host.readControllerWork).not.toHaveBeenCalled();
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  expect(host.runBoundedChild.mock.calls[0]?.[1]).toMatchObject({
    invocation: { read_token: token },
  });
});

test('a missing, disabled or other-org observer connection fails before any request', async () => {
  const cases = [
    { label: 'missing', row: undefined },
    { label: 'disabled', row: connectionRow({ status: 'disabled' }) },
    { label: 'other org', row: connectionRow({ org_id: '10000000-0000-4000-8000-000000000009' }) },
  ];
  for (const item of cases) {
    store.facts.clear();
    host.runBoundedChild.mockClear();
    credentialHost.readObservationConnection.mockResolvedValue({
      reference: readConnection,
      row: item.row,
    });
    await expect(
      observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
    ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
    expect(host.runBoundedChild).not.toHaveBeenCalled();
    expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 1))).toBe(false);
  }
});

test('an observer connection shared with an env reference is unavailable', async () => {
  const declared = configFor();
  const shared = mtestEvalConfigSchema.parse({
    ...declared,
    env: {
      ...declared.env,
      OBSERVER_TOKEN: {
        kind: 'connection',
        name: connectionName,
        field: 'read_token',
        id: connectionId,
        revision: 1,
      },
    },
  });
  host.readControllerWork.mockResolvedValue(workFor(shared));

  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 1))).toBe(false);
});

test('a missing connection cipher is unavailable before any request', async () => {
  config = { ...baseConfig };

  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 1))).toBe(false);
});

test('an observer connection disabled between phases fails the final read closed', async () => {
  credentialHost.readObservationConnection
    .mockResolvedValueOnce({ reference: readConnection, row: connectionRow() })
    .mockResolvedValueOnce({
      reference: readConnection,
      row: connectionRow({ status: 'disabled' }),
    });

  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  await expect(
    observeAfterRelease(config, pool, scope, releaseFor(), attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE' });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  expect(
    [...store.facts.keys()].filter((path) => path.includes('observation-after-')),
  ).toStrictEqual([]);
});

test('the observer credential never appears in a controller fact', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  await observeAfterRelease(config, pool, scope, releaseFor(), attemptDirectory, before());

  for (const [path, value] of store.facts) {
    expect(path).not.toContain(token);
    expect(value).not.toContain(token);
  }
});

test('the baseline reads once and reuses its committed receipt without another child', async () => {
  const first = await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  expect(first).toMatchObject({
    phase: 'before',
    generation: 1,
    issue_id: issue,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
  });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 1))).toBe(true);

  const second = await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  expect(second).toStrictEqual(first);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
});

test('a lost first read advances to one new generation and keeps the original request', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  const firstRequest = store.facts.get(observationRequestPath(attemptDirectory, 'before', 1));
  // Simulate a crash after the request but before the receipt was published.
  const receipt = [...store.facts.keys()].find((path) => path.includes('observation-before-1-'));
  expect(receipt).toBeDefined();
  store.facts.delete(receipt ?? '');

  const settled = await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  expect(settled).toMatchObject({ phase: 'before', generation: 2 });
  expect(store.facts.get(observationRequestPath(attemptDirectory, 'before', 1))).toBe(firstRequest);
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 2))).toBe(true);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(2);
});

test('an abort before the request writes no fact and consumes no generation', async () => {
  const controller = new AbortController();
  controller.abort();

  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, controller.signal),
  ).rejects.toThrow();
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 1))).toBe(false);
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('a shutdown abort after the request write reuses the same generation', async () => {
  const controller = new AbortController();
  host.runBoundedChild.mockImplementationOnce(() => {
    controller.abort();
    return Promise.reject(new Error('aborted'));
  });

  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, controller.signal),
  ).rejects.toThrow();
  const original = store.facts.get(observationRequestPath(attemptDirectory, 'before', 1));
  expect(original).toBeDefined();
  const identity = linearObservationRequestSchema.parse(JSON.parse(original ?? '{}')).identity;
  expect(store.facts.has(observationAbortedPath(attemptDirectory, 'before', 1, identity))).toBe(
    true,
  );
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 2))).toBe(false);

  const settled = await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  expect(settled).toMatchObject({ phase: 'before', generation: 1, identity });
  expect(store.facts.get(observationRequestPath(attemptDirectory, 'before', 1))).toBe(original);
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 2))).toBe(false);
});

test('a child exit consumes a generation even after an abort marker', async () => {
  const controller = new AbortController();
  host.runBoundedChild.mockImplementationOnce(() => {
    controller.abort();
    return Promise.reject(new Error('aborted'));
  });
  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, controller.signal),
  ).rejects.toThrow();
  const original = store.facts.get(observationRequestPath(attemptDirectory, 'before', 1));
  const identity = linearObservationRequestSchema.parse(JSON.parse(original ?? '{}')).identity;
  store.facts.set(
    observationExitPath(attemptDirectory, identity),
    JSON.stringify({ scope, identity, code: 1, stderr: '' }),
  );

  const settled = await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  expect(settled).toMatchObject({ phase: 'before', generation: 2 });
  expect(store.facts.has(observationRequestPath(attemptDirectory, 'before', 2))).toBe(true);
});

test('a second lost read writes a terminal unresolved marker and never reads again', async () => {
  store.facts.set(
    observationRequestPath(attemptDirectory, 'before', 2),
    JSON.stringify(requestFor({ generation: 2 })),
  );

  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  const marker = store.facts.get(observationUnresolvedPath(attemptDirectory, 'before'));
  expect(marker).toBeDefined();
  expect(parseUnresolved(marker)).toMatchObject({
    phase: 'before',
    reason: 'READ_EXHAUSTED',
  });

  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('two receipts for one phase are a conflict, never a choice', async () => {
  const settled = await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  if (!settled) {
    throw new Error('Expected a sealed before receipt.');
  }
  const second = requestFor({ generation: 2 });
  await saveLinearObservationReceipt(
    attemptDirectory,
    linearObservationReceiptSchema.parse({
      ...settled,
      identity: second.identity,
      generation: 2,
    }),
  );
  store.facts.set(observationRequestPath(attemptDirectory, 'before', 2), JSON.stringify(second));

  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
  expect(
    parseUnresolved(store.facts.get(observationUnresolvedPath(attemptDirectory, 'before'))),
  ).toMatchObject({ reason: 'RECEIPT_CONFLICT' });
});

test('a receipt without its request is a conflict', async () => {
  const orphan = {
    protocol: 'linear_mtest_observation_v2',
    phase: 'before',
    generation: 1,
    scope,
    identity: randomUUID(),
    issue_id: issue,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    destination: 'https://api.linear.app/graphql',
    observed_at: new Date().toISOString(),
    committed_at: new Date().toISOString(),
    issue: observedIssue,
  };
  store.facts.set(
    observationReceiptPath(attemptDirectory, 'before', 1, orphan.identity),
    JSON.stringify(orphan),
  );

  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('a request from a different scope is refused', async () => {
  store.facts.set(
    observationRequestPath(attemptDirectory, 'before', 1),
    JSON.stringify(
      requestFor({ scope: { ...scope, org_id: '10000000-0000-4000-8000-000000000009' } }),
    ),
  );

  await expect(
    observeBeforeLaunch(config, pool, scope, attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('the final read is skipped once acknowledged or when the frozen config declares none', async () => {
  expect(
    await observeAfterRelease(
      config,
      pool,
      scope,
      releaseFor({ pending: false }),
      attemptDirectory,
      before(),
    ),
  ).toBeNull();

  host.readReleasedControllerWork.mockResolvedValue(workFor(configFor(false)));
  expect(
    await observeAfterRelease(config, pool, scope, releaseFor(), attemptDirectory, before()),
  ).toBeNull();
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('a declaring trial with no sealed baseline is unresolved and never acknowledged', async () => {
  await expect(
    observeAfterRelease(config, pool, scope, releaseFor(), attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).not.toHaveBeenCalled();
  expect(
    parseUnresolved(store.facts.get(observationUnresolvedPath(attemptDirectory, 'after'))),
  ).toMatchObject({ phase: 'after', reason: 'RELEASE_MISMATCH' });
});

test('a baseline sealed under different frozen work is unresolved', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  host.readReleasedControllerWork.mockResolvedValue({
    ...workFor(),
    input_manifest: { ...workFor().input_manifest, sha256: 'd'.repeat(64) },
  });

  await expect(
    observeAfterRelease(config, pool, scope, releaseFor(), attemptDirectory, before()),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
});

test('the final read follows the stop and binds its acknowledgement', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  const released = releaseFor();

  const receipt = await observeAfterRelease(
    config,
    pool,
    scope,
    released,
    attemptDirectory,
    before(),
  );
  expect(receipt).toMatchObject({
    phase: 'after',
    generation: 1,
    capture_sha256: captureSha,
    release_acknowledgement_sha256: captureSha,
    issue_id: issue,
  });
  expect(receipt?.phase === 'after' && receipt.stop_proof_sha256).toMatch(/^[a-f0-9]{64}$/u);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(2);

  const reused = await observeAfterRelease(
    config,
    pool,
    scope,
    released,
    attemptDirectory,
    before(),
  );
  expect(reused).toStrictEqual(receipt);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(2);
});

test('a stop identity or capture manifest that differs from the release is refused', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());

  await expect(
    observeAfterRelease(
      config,
      pool,
      scope,
      releaseFor({ stopIdentity: { ...podIdentity, uid: 'other-pod' } }),
      attemptDirectory,
      before(),
    ),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);

  await expect(
    observeAfterRelease(
      config,
      pool,
      scope,
      releaseFor({ configSha: '0'.repeat(64) }),
      attemptDirectory,
      before(),
    ),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_UNRESOLVED' });
  expect(
    parseUnresolved(store.facts.get(observationUnresolvedPath(attemptDirectory, 'after'))),
  ).toMatchObject({ phase: 'after', reason: 'RELEASE_MISMATCH' });
});

test('a final read before the committed stop is refused without a receipt', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  const stoppedAt = new Date(Date.now() + 30_000).toISOString();
  const releasedAt = new Date(Date.now() + 31_000).toISOString();

  await expect(
    observeAfterRelease(
      config,
      pool,
      scope,
      releaseFor({ stoppedAt, releasedAt }),
      attemptDirectory,
      before(),
    ),
  ).rejects.toMatchObject({ code: 'LINEAR_OBSERVATION_CONFLICT' });
  expect(
    [...store.facts.keys()].filter((path) => path.includes('observation-after-1-')),
  ).toHaveLength(0);
});

test('no grading, verdict or result fact is written by either phase', async () => {
  await observeBeforeLaunch(config, pool, scope, attemptDirectory, before());
  await observeAfterRelease(config, pool, scope, releaseFor(), attemptDirectory, before());

  for (const [path, text] of store.facts) {
    expect(path.includes('outcome') || path.includes('verdict') || path.includes('grade')).toBe(
      false,
    );
    expect(text).not.toContain(otherIssue);
  }
});
