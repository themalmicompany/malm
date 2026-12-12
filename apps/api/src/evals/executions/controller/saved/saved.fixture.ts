import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerSavedIdentity,
  controllerTrialCheckpointSchema,
} from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';

export const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture@127.0.0.1:1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/controller/runtime',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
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

export const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  evaluation_id: '10000000-0000-4000-8000-000000000002',
  execution_id: '10000000-0000-4000-8000-000000000003',
  request_id: '10000000-0000-4000-8000-000000000004',
  controller_id: '10000000-0000-4000-8000-000000000005',
  action_revision: 1,
};
export const action = controllerExecutionActionSchema.parse({
  protocol: 'controller_execution_action_v1',
  scope,
  phase: 'saved',
  state: 'unknown',
  artifact_sha256: 'a'.repeat(64),
  saved: { active: true },
  resources: {
    concurrency: 4,
    cpu_millis: 500,
    memory_mib: 768,
    disk_mib: 128,
    pids: 192,
    timeout_seconds: 0,
  },
  lease_expires_at: new Date(Date.now() + 120000).toISOString(),
});
export const trialId = '10000000-0000-4000-8000-000000000006';
export const { unit } = controllerSavedIdentity(action);
export const trialUnit = unit + '-' + sha256(Buffer.from(trialId)).slice(0, 32);
/** Concurrency 1 runs every trial under the parent unit, as the saved serial path does. */
export const serialAction = controllerExecutionActionSchema.parse({
  ...action,
  resources: { ...action.resources, concurrency: 1 },
});

export const queuedTrialId = 'scenario-0-coding-agent-0-repeat-1';
export const gradeId = '10000000-0000-4000-8000-000000000009';
export const record = `trials/${queuedTrialId}/attempts/1/trial.json`;
export const captured = controllerTrialCheckpointSchema.parse({
  org_id: scope.org_id,
  evaluation_id: scope.evaluation_id,
  execution_id: scope.execution_id,
  trial_id: queuedTrialId,
  attempt: 1,
  request_id: scope.request_id,
  controller_id: scope.controller_id,
  controller_epoch: scope.action_revision,
  owner_epoch: scope.action_revision,
  protocol: 'trial_capture_v1',
  schema_version: 1,
  sequence: 1,
  status: 'completed',
  action_revision: scope.action_revision,
  config_sha256: 'b'.repeat(64),
  input_sha256: 'c'.repeat(64),
  preparation_sha256: 'd'.repeat(64),
  release_hash: action.artifact_sha256,
  redaction_checked: true,
  attempts: [
    {
      trial_id: queuedTrialId,
      attempt: 1,
      status: 'completed',
      record,
      grade: null,
      recovery: { status: 'not_started', envelope: null, missing: [] },
    },
  ],
  files: [
    { path: 'execution.json', bytes: 10, sha256: 'e'.repeat(64) },
    { path: record, bytes: 10, sha256: 'f'.repeat(64) },
  ],
});
export const capturedBody = canonicalJson(toJsonValue(captured));
export const sourceCheckpoint = {
  key: 'captures/source.json',
  bytes: capturedBody.bytes.length,
  sha256: capturedBody.hash,
};
export const queuedTrial = {
  trial_id: queuedTrialId,
  state: 'queued',
  reviewer: null,
  grade_id: gradeId,
  attempt: 1,
  created_at: '2026-11-26T09:00:00.000Z',
  native_checkpoint: sourceCheckpoint,
  baseline_checkpoint: null,
};
export const savedWork = (overrides: Record<string, unknown> = {}) => ({
  config: {
    scenarios: [{ id: 'scenario-1' }],
    agents: [{ kind: 'claude' }],
    settings: { repetitions: 1 },
  },
  review_agents: [{ kind: 'claude' }],
  controller_action: { state: 'running' },
  trials: [queuedTrial],
  cancelled: false,
  organization_live: true,
  eligible: true,
  judging: false,
  ...overrides,
});
const reviewerLabels = { 'malm.io/intent': '70000000-0000-4000-8000-000000000001' };
/** Stored Kubernetes records, so recovery decodes them through the adapter `grant`. */
export const reviewerPlan = {
  operation: {
    scope: {
      org_id: scope.org_id,
      execution_id: scope.execution_id,
      trial_id: queuedTrialId,
      attempt: 1,
      request_id: scope.request_id,
      controller_id: scope.controller_id,
      controller_epoch: 1,
    },
    context_id: gradeId,
    environment: { namespace: 'malm-x' },
  },
  intent: {
    kind: 'kubernetes',
    name: 'trial-' + 'a'.repeat(32),
    labels: reviewerLabels,
    created_at: '2026-01-01T00:00:00.000Z',
    spec: {
      protocol: 'kubernetes_attempt_v1',
      namespace: 'malm-x',
      image: 'registry.example/runtime@sha256:' + 'a'.repeat(64),
      artifact_sha256: 'b'.repeat(64),
      pod_spec_sha256: 'c'.repeat(64),
    },
  },
  identity: {
    kind: 'kubernetes',
    id: '70000000-0000-4000-8000-000000000002',
    labels: reviewerLabels,
    detail: {
      namespace: 'malm-x',
      name: 'trial-' + 'a'.repeat(32),
      disk_uid: '70000000-0000-4000-8000-000000000003',
      volume_uid: '70000000-0000-4000-8000-000000000005',
      volume_name: 'pv-reviewer',
      node_name: 'node-1',
      node_uid: '70000000-0000-4000-8000-000000000004',
    },
  },
};
