import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, vi } from 'vitest';
import { openDatabase, type Database } from '../../../database/connection.ts';
import { canonicalJson, parseJson, toJsonValue, type ConnectionUse } from '@malm/contracts';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
  mtestEvalConfigSchema,
  linearObservationRequestSchema,
  linearObservationUnresolvedSchema,
  type LinearObservationRequest,
} from '@malm/eval-contracts';
import { connectionCipher } from '../../../connections/encryption.ts';
import { executionControllerConfigSchema } from './config.schema.ts';
import { credentialHost, host, store } from './observation-lifecycle-mocks.fixture.ts';

export const token = 'fixture-linear-read-token-0123456789';
export const source = 'c'.repeat(64);
export const artifact = 'a'.repeat(64);
export const captureSha = 'e'.repeat(64);
export const address = '1.1.1.1';
export const issue = '08b9022e-c2a9-4777-9673-02fd3179ca57';
export const otherIssue = '08b9022e-c2a9-4777-9673-02fd3179ca58';
export const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
export const connectionId = '70000000-0000-4000-8000-000000000001';
export const connectionName = 'mtest-linear-read';
export const readConnection = {
  kind: 'connection',
  name: connectionName,
  field: 'read_token',
  id: connectionId,
  revision: 1,
};
export const cipher = connectionCipher({ active: 'test', keys: { test: 'ab'.repeat(32) } });
export const connectionRow = (
  overrides: { status?: string; org_id?: string; use?: ConnectionUse } = {},
) => {
  const orgId = overrides.org_id ?? scope.org_id;
  return {
    org_id: orgId,
    id: connectionId,
    revision: 1,
    name: connectionName,
    use: overrides.use ?? 'trial',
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
export const podIdentity = {
  namespace: 'malm-trials',
  name: 'trial-' + 'f'.repeat(32),
  uid: 'pod-uid',
  disk_uid: 'disk-uid',
};
export const observedIssue = {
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

export const configFor = (observation = true) =>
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

export const frozenConfig = configFor();
export const configSha = canonicalJson(toJsonValue(frozenConfig)).hash;

export const baseConfig = executionControllerConfigSchema.parse({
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

export const replyFor = (observed_at = new Date().toISOString(), issueId = issue) => ({
  protocol: 'linear_mtest_snapshot_v1',
  query_version: MTEST_LINEAR_QUERY_VERSION,
  document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
  observed_at,
  issue: { ...observedIssue, id: issueId },
});

export const workFor = (frozen = frozenConfig) => ({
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

export const requestFor = (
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

export const parseUnresolved = (text: string | undefined) => {
  return linearObservationUnresolvedSchema.parse(parseJson(text ?? '{}'));
};

export const releaseFor = (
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

export const pool: Database = openDatabase(
  'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
);
export const before = (): AbortSignal => new AbortController().signal;

/**
 * Registers the per-test controller state: a fresh state directory with the
 * connection key file, the pinned runtime and a Linear child that answers with
 * the requested issue. Tests read the current paths and config from the result.
 */
export const useObservationLifecycle = () => {
  const lifecycle = { config: baseConfig, stateDirectory: '', attemptDirectory: '' };
  beforeEach(async () => {
    vi.resetAllMocks();
    store.facts.clear();
    lifecycle.stateDirectory = await mkdtemp('/tmp/malm-obs-lifecycle-');
    lifecycle.attemptDirectory = join(
      lifecycle.stateDirectory,
      'runs',
      scope.execution_id,
      scope.trial_id,
      '1',
    );
    const keysFile = join(lifecycle.stateDirectory, 'connection-keys.json');
    await writeFile(keysFile, JSON.stringify({ active: 'test', keys: { test: 'ab'.repeat(32) } }), {
      mode: 0o600,
    });
    await chmod(keysFile, 0o600);
    lifecycle.config = { ...baseConfig, CONNECTION_KEYS_FILE: keysFile };
    credentialHost.readObservationConnection.mockResolvedValue({
      reference: readConnection,
      row: connectionRow(),
    });
    host.readControllerWork.mockResolvedValue(workFor());
    host.readReleasedControllerWork.mockResolvedValue(workFor());
    host.resolvePublicDestination.mockResolvedValue({ address, family: 4 });
    host.retainedControllerRuntime.mockResolvedValue(lifecycle.config);
    host.pinnedControllerRuntime.mockResolvedValue({
      runtime: lifecycle.config,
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
    await rm(lifecycle.stateDirectory, { recursive: true, force: true });
  });

  afterAll(async () => {
    await pool.$client.end();
  });
  return lifecycle;
};
