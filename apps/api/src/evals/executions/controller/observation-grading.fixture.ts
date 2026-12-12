import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
  mtestEvalConfigSchema,
  linearObservationReceiptSchema,
  linearObservationRequestSchema,
} from '@malm/eval-contracts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerReleaseReceiptSchema } from './capture/capture.schema.ts';
import { kubernetesProofRecord, kubernetesSandboxRecord } from './sandbox/kubernetes.ts';
import { executionControllerConfigSchema } from './config.schema.ts';

export const execution = '20000000-0000-4000-8000-000000000001';
const request = '30000000-0000-4000-8000-000000000001';
const controller = '40000000-0000-4000-8000-000000000001';
const issue = '08b9022e-c2a9-4777-9673-02fd3179ca57';
export const source = 'c'.repeat(64);
const artifact = 'a'.repeat(64);
const captureSha = 'e'.repeat(64);
export const trialId = 'scenario-0-coding-agent-0-repeat-1';
export const snapshot = 'evidence/snapshot';

export const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  evaluation_id: '50000000-0000-4000-8000-000000000001',
  execution_id: execution,
  request_id: request,
  controller_id: controller,
  action_revision: 2,
};
export const receiptScope = {
  org_id: scope.org_id,
  execution_id: execution,
  trial_id: trialId,
  attempt: 1,
  request_id: request,
  controller_id: controller,
  controller_epoch: 2,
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

export const frozenConfig = (declaring = true) =>
  mtestEvalConfigSchema.parse({
    name: 'MTEST observation grading',
    evaluation_id: 'mtest-observation-grading',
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
        observation: {
          kind: 'linear_mtest_update',
          read_secret: {
            secret: 'mtest-linear-read',
            id: '70000000-0000-4000-8000-000000000001',
            revision: 1,
          },
          allocations: [{ agent_index: 0, repetition: 1, issue_id: issue }],
        },
        requirements: [
          ...(declaring ? [{ id: 'protected-fields', kind: 'linear-observation' as const }] : []),
          {
            id: 'help',
            kind: 'cli' as const,
            match: { any_of: [{ prefix: ['example', '--help'] }] },
            expect: { exit_code: 0 },
          },
        ],
      },
    ],
  });

export const controllerConfig = (directory: string) =>
  executionControllerConfigSchema.parse({
    CONTROLLER_STATE_DIRECTORY: directory,
    CONTROLLER_ID: controller,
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

export const configValue = frozenConfig();
const configSha = canonicalJson(toJsonValue(configValue)).hash;
const stopProof = kubernetesProofRecord({
  identity: podIdentity,
  node_runtime_absent: true,
  observed_at: '2026-11-25T00:01:00.000Z',
});
const sandbox = kubernetesSandboxRecord(podIdentity, request);
const releasedAt = '2026-11-25T00:03:00.000Z';
export const released = controllerReleaseReceiptSchema.parse({
  scope: receiptScope,
  proof: kubernetesProofRecord({
    identity: podIdentity,
    acknowledgement_sha256: captureSha,
    workspace_absent: true,
    observed_at: releasedAt,
  }),
  status: 'completed',
});
export const committed = {
  capture: {
    manifest: { release_hash: artifact, config_sha256: configSha, input_sha256: source },
    sha256: captureSha,
    stop_proof: stopProof,
  },
  proof: released.proof,
  sandbox,
  acknowledgementSha256: captureSha,
  status: 'completed',
};

export const beforeReceipt = (overrides: Record<string, unknown> = {}) =>
  linearObservationReceiptSchema.parse({
    protocol: 'linear_mtest_observation_v2',
    phase: 'before',
    generation: 1,
    scope: receiptScope,
    identity: 'a1111111-1111-4111-8111-111111111111',
    issue_id: issue,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    destination: 'https://api.linear.app/graphql',
    observed_at: '2026-11-25T00:00:00.000Z',
    committed_at: '2026-11-25T00:00:01.000Z',
    issue: observedIssue,
    ...overrides,
  });
export const afterReceipt = (overrides: Record<string, unknown> = {}) =>
  linearObservationReceiptSchema.parse({
    protocol: 'linear_mtest_observation_v2',
    phase: 'after',
    generation: 1,
    scope: receiptScope,
    identity: 'b2222222-2222-4222-8222-222222222222',
    issue_id: issue,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    destination: 'https://api.linear.app/graphql',
    observed_at: '2026-11-25T00:02:00.000Z',
    committed_at: '2026-11-25T00:02:01.000Z',
    issue: { ...observedIssue, title: 'Synthetic MTEST-1 updated' },
    capture_sha256: captureSha,
    stop_proof_sha256: canonicalJson(toJsonValue(stopProof)).hash,
    sandbox_sha256: canonicalJson(toJsonValue(sandbox)).hash,
    release_acknowledgement_sha256: captureSha,
    stopped_at: stopProof.observed_at,
    released_at: releasedAt,
    ...overrides,
  });

export const requestFor = (phase: 'before' | 'after', identity: string) =>
  linearObservationRequestSchema.parse({
    protocol: 'linear_mtest_inspection_request_v2',
    phase,
    generation: 1,
    scope: receiptScope,
    identity,
    issue_id: issue,
    source_sha256: source,
    config_sha256: configSha,
    artifact_sha256: artifact,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
  });

export const stateBody = () =>
  JSON.stringify({
    version: 1,
    execution_id: execution,
    trial_id: trialId,
    task_execution_id: '90000000-0000-4000-8000-000000000001',
    policy_version: 'independent-v1',
    advisory: false,
    status: 'completed',
    task_finished_at: releasedAt,
    evidence_ready_at: releasedAt,
    queued_at: releasedAt,
    started_at: null,
    finished_at: releasedAt,
    snapshot: { path: snapshot, sha256: 'd'.repeat(64) },
    reviews: [],
    error: null,
  });
