import { expect, test } from 'vitest';
import { buildKubernetesStatus } from './status.ts';
import { kubernetesStatusExecutionSchema } from './status.schema.ts';
import {
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../controller/sandbox/kubernetes.ts';

const id = '20000000-0000-4000-8000-000000000001';
const request = '20000000-0000-4000-8000-000000000002';
const executionId = '20000000-0000-4000-8000-000000000003';
const controller = '20000000-0000-4000-8000-000000000004';
const trialId = 'scenario-0-coding-agent-0-repeat-1';
const pod = {
  namespace: 'malm-fixture',
  name: `trial-${'b'.repeat(32)}`,
  uid: '20000000-0000-4000-8000-000000000006',
  disk_uid: '20000000-0000-4000-8000-000000000007',
};
const identity = kubernetesSandboxRecord(pod, request);
const scope = {
  org_id: id,
  execution_id: executionId,
  trial_id: trialId,
  attempt: 1,
  request_id: request,
  controller_id: controller,
  controller_epoch: 1,
};

const execution = kubernetesStatusExecutionSchema.parse({
  id: executionId,
  org_id: id,
  evaluation_id: '20000000-0000-4000-8000-000000000005',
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
});

// Pins current behavior: a restart during a trial ends it unknown. Not yet confirmed as intended.
test('pin: an attempt a controller restart interrupted stays unknown with its recorded cause', () => {
  const result = buildKubernetesStatus({
    execution,
    attempts: [
      {
        ...scope,
        status: 'unknown',
        claimed_at: null,
        start_granted_at: null,
        released_at: null,
        task_may_have_started: true,
        sandbox: identity,
        safe_failure: {
          protocol: 'controller_interrupted_runtime_v1',
          scope,
          proof: kubernetesProofRecord({
            identity: pod,
            node_runtime_absent: true,
            observed_at: '2026-01-01T00:02:00.000Z',
          }),
        },
        capture_checkpoint_applied_at: null,
        checkpoint_sha256: 'a'.repeat(64),
        capture_state: 'reserved',
        capture_sha256: null,
        stop_proof: null,
        release_proof: null,
        release_receipt_pending: null,
        capture_outcome: null,
        saved_outcome: null,
        verdict: null,
      },
    ],
    reviews: [],
    unmaterialized: null,
    preparation_failure: null,
    execution_failure: null,
    capacity_wait: null,
    report: { head: null, checkpoint: null },
  });
  expect(result.trial_failures).toStrictEqual([
    {
      trial_id: trialId,
      attempt: 1,
      code: 'CONTROLLER_TASK_INTERRUPTED',
      message: 'The controller lost the runtime after the task may have started.',
      next: 'Inspect the captured evidence for this trial, then retry the execution if its outcome is still needed.',
    },
  ]);
});
