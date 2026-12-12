import { buildKubernetesStatus } from './status.ts';
import { kubernetesStatusExecutionSchema } from './status.schema.ts';
import {
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../controller/sandbox/kubernetes.ts';

export const id = '20000000-0000-4000-8000-000000000001';
export const request = '20000000-0000-4000-8000-000000000002';
export const executionId = '20000000-0000-4000-8000-000000000003';
export const controller = '20000000-0000-4000-8000-000000000004';
export const evaluation = '20000000-0000-4000-8000-000000000005';
export const checkpointSha = 'a'.repeat(64);
const pod = {
  namespace: 'malm-fixture',
  name: `trial-${'b'.repeat(32)}`,
  uid: '20000000-0000-4000-8000-000000000006',
  disk_uid: '20000000-0000-4000-8000-000000000007',
};
export const identity = kubernetesSandboxRecord(pod, request);
export const checkpoint = {
  key: `fixture/${checkpointSha}/manifest.json`,
  sha256: checkpointSha,
  bytes: 10,
};

export type Input = Parameters<typeof buildKubernetesStatus>[0];
export type Attempt = Input['attempts'][number];
export type Review = Input['reviews'][number];

export const execution = (overrides: Partial<Input['execution']> = {}): Input['execution'] =>
  kubernetesStatusExecutionSchema.parse({
    id: executionId,
    org_id: id,
    evaluation_id: evaluation,
    status: 'running',
    cancel_requested_at: null,
    selected_trials: [],
    work_request: {
      request_id: request,
      request_hash: 'f'.repeat(64),
      action_revision: 1,
      state: 'started',
      requested_by: { kind: 'api-key', id: 'fixture-key' },
      requested_at: '2026-01-01T00:00:00.000Z',
      action: 'execute',
    },
    ...overrides,
  });

export const attempt = (overrides: Partial<Attempt> = {}): Attempt => ({
  org_id: id,
  execution_id: executionId,
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: request,
  controller_id: controller,
  controller_epoch: 1,
  status: 'running',
  claimed_at: null,
  start_granted_at: null,
  released_at: null,
  task_may_have_started: true,
  sandbox: identity,
  safe_failure: null,
  capture_checkpoint_applied_at: null,
  checkpoint_sha256: checkpointSha,
  capture_state: 'reserved',
  capture_sha256: null,
  stop_proof: null,
  release_proof: null,
  release_receipt_pending: null,
  capture_outcome: null,
  saved_outcome: null,
  verdict: null,
  ...overrides,
});

export const review = (overrides: Partial<Review> = {}): Review => ({
  trial_id: attempt().trial_id,
  attempt: 1,
  request_id: request,
  state: 'queued',
  automatic: true,
  action_state: null,
  checkpoint_sha256: null,
  claimed_at: null,
  launch_granted_at: null,
  grade_committed_at: null,
  reviewer: null,
  ...overrides,
});

export const stopProof = kubernetesProofRecord({
  identity: pod,
  node_runtime_absent: true,
  observed_at: '2026-01-01T00:02:00.000Z',
});
export const releaseWire = {
  identity: pod,
  acknowledgement_sha256: checkpointSha,
  workspace_absent: true as const,
  observed_at: '2026-01-01T00:03:00.000Z',
};
export const releaseProof = kubernetesProofRecord(releaseWire);
export const noStartProof = {
  protocol: 'controller_no_start_v1' as const,
  scope: {
    org_id: id,
    execution_id: executionId,
    trial_id: attempt().trial_id,
    attempt: 1,
    request_id: request,
    controller_id: controller,
    controller_epoch: 1,
  },
  workspace_absent: true as const,
  placement: 'removed' as const,
  host: {
    unit: `malm-kube-${'c'.repeat(32)}`,
    group: `/system.slice/malm-kube-${'c'.repeat(32)}.service`,
    cgroup_absent: true,
    descendants_absent: true as const,
    boot_id: '20000000-0000-4000-8000-000000000008',
    observed_at: '2026-01-01T00:01:30.000Z',
  },
  observed_at: '2026-01-01T00:01:30.000Z',
};
export const head = {
  org_id: id,
  evaluation_id: evaluation,
  execution_id: executionId,
  request_id: request,
  controller_id: controller,
  action_revision: 1,
  protocol: 'controller_execution_results_v1' as const,
  manifest_sha256: checkpointSha,
  checkpoint,
  status: 'failed' as const,
};

export const selected = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    trial_id: `scenario-0-coding-agent-0-repeat-${String(index + 1)}`,
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: index + 1,
    attempt: 1,
  }));

export const status = (input: Partial<Input> = {}) =>
  buildKubernetesStatus({
    execution: execution(),
    attempts: [],
    reviews: [],
    unmaterialized: null,
    preparation_failure: null,
    execution_failure: null,
    capacity_wait: null,
    report: { head: null, checkpoint: null },
    ...input,
  });
