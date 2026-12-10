import { expect, test } from 'vitest';
import { executionSchema, kubernetesExecutionStatusSchema } from '@malm/eval-contracts';
import { buildKubernetesStatus } from './status.ts';
import { kubernetesStatusExecutionSchema } from './status.schema.ts';

const id = '20000000-0000-4000-8000-000000000001';
const request = '20000000-0000-4000-8000-000000000002';
const executionId = '20000000-0000-4000-8000-000000000003';
const controller = '20000000-0000-4000-8000-000000000004';
const evaluation = '20000000-0000-4000-8000-000000000005';
const checkpointSha = 'a'.repeat(64);
const identity = {
  namespace: 'malm-fixture',
  name: `trial-${'b'.repeat(32)}`,
  uid: '20000000-0000-4000-8000-000000000006',
  disk_uid: '20000000-0000-4000-8000-000000000007',
};
const checkpoint = {
  key: `fixture/${checkpointSha}/manifest.json`,
  sha256: checkpointSha,
  bytes: 10,
};

type Input = Parameters<typeof buildKubernetesStatus>[0];
type Attempt = Input['attempts'][number];
type Review = Input['reviews'][number];

const execution = (overrides: Partial<Input['execution']> = {}): Input['execution'] =>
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

const attempt = (overrides: Partial<Attempt> = {}): Attempt => ({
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
  pod_identity: identity,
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

const review = (overrides: Partial<Review> = {}): Review => ({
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

const stopProof = {
  identity,
  node_runtime_absent: true as const,
  observed_at: '2026-01-01T00:02:00.000Z',
};
const releaseProof = {
  identity,
  acknowledgement_sha256: checkpointSha,
  workspace_absent: true as const,
  observed_at: '2026-01-01T00:03:00.000Z',
};
const noStartProof = {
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
const head = {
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

const selected = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    trial_id: `scenario-0-coding-agent-0-repeat-${String(index + 1)}`,
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: index + 1,
    attempt: 1,
  }));

const status = (input: Partial<Input> = {}) =>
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

test('claimed attempts map to requested while cancellation stays distinct', () => {
  const result = status({
    execution: execution({ status: 'cancelled', cancel_requested_at: '2026-01-01T00:05:00Z' }),
    attempts: [
      attempt({ status: 'preparing', start_granted_at: null, task_may_have_started: false }),
      attempt({
        trial_id: 'scenario-0-coding-agent-0-repeat-2',
        status: 'cancelled',
        released_at: '2026-01-01T00:04:00Z',
      }),
    ],
  });
  expect(result.trials).toStrictEqual({
    queued: 0,
    preparing: 0,
    requested: 1,
    running: 0,
    stopping: 0,
    finalizing: 0,
    completed: 0,
    failed: 0,
    cancelled: 1,
    unknown: 0,
  });
  expect(result.stage).toBe('stopping');
});

test('capture, stop, release and report remain independent', () => {
  const stopped = status({
    attempts: [
      attempt({
        claimed_at: '2026-01-01T00:00:00Z',
        start_granted_at: '2026-01-01T00:01:00Z',
        status: 'finalizing',
        capture_state: 'verified',
        stop_proof: stopProof,
      }),
    ],
  });
  expect({
    capture: stopped.capture,
    stop: stopped.stop,
    release: stopped.release,
    wait: stopped.wait,
  }).toStrictEqual({
    capture: { complete: 0, pending: 1, unavailable: 0 },
    stop: { verified: 1, not_started: 0, unverified: 0 },
    release: { verified: 0, pending_receipt: 0, not_started: 0, unreleased: 1, unverified: 0 },
    wait: {
      code: 'awaiting_capture',
      message: 'Runtime stop is recorded. Evidence capture is still pending.',
      trials: 1,
    },
  });

  const released = status({
    execution: execution({ status: 'completed' }),
    attempts: [
      attempt({
        status: 'completed',
        capture_state: 'applied',
        capture_sha256: checkpointSha,
        stop_proof: stopProof,
        release_proof: releaseProof,
        release_receipt_pending: 'true',
        released_at: '2026-01-01T00:03:00Z',
        capture_checkpoint_applied_at: '2026-01-01T00:02:30Z',
      }),
    ],
    report: {
      head,
      checkpoint,
    },
  });
  expect({
    capture: released.capture,
    stop: released.stop,
    release: released.release,
    report: released.report,
    wait: released.wait,
  }).toStrictEqual({
    capture: { complete: 1, pending: 0, unavailable: 0 },
    stop: { verified: 1, not_started: 0, unverified: 0 },
    release: { verified: 0, pending_receipt: 1, not_started: 0, unreleased: 0, unverified: 0 },
    report: {
      ready: false,
      status: null,
    },
    wait: {
      code: 'awaiting_receipt',
      message: 'Trial release is committed; the release acknowledgement receipt is still pending.',
      trials: 1,
    },
  });
});

test('pending receipt and reviewer cleanup block a report and name the wait', () => {
  const released = attempt({
    status: 'completed',
    capture_state: 'applied',
    capture_sha256: checkpointSha,
    stop_proof: stopProof,
    release_proof: releaseProof,
    release_receipt_pending: 'true',
    released_at: '2026-01-01T00:03:00Z',
    capture_checkpoint_applied_at: '2026-01-01T00:02:30Z',
  });
  const receipt = status({
    execution: execution({ status: 'completed' }),
    attempts: [released],
    report: { head, checkpoint },
  });
  expect({
    stage: receipt.stage,
    report: receipt.report,
    wait: receipt.wait,
    release: receipt.release,
  }).toStrictEqual({
    stage: 'finalizing',
    report: { ready: false, status: null },
    wait: {
      code: 'awaiting_receipt',
      message: 'Trial release is committed; the release acknowledgement receipt is still pending.',
      trials: 1,
    },
    release: { verified: 0, pending_receipt: 1, not_started: 0, unreleased: 0, unverified: 0 },
  });

  const cleanup = status({
    execution: execution({ status: 'completed' }),
    attempts: [{ ...released, release_receipt_pending: null }],
    reviews: [
      review({
        state: 'verified',
        checkpoint_sha256: checkpointSha,
        reviewer: { placement_requested: true, identity: null, release_proof: null },
      }),
    ],
    report: { head, checkpoint },
  });
  expect({
    stage: cleanup.stage,
    report: cleanup.report,
    wait: cleanup.wait,
    release: cleanup.release,
    review_release: cleanup.review_release,
  }).toStrictEqual({
    stage: 'finalizing',
    report: { ready: false, status: null },
    wait: {
      code: 'awaiting_reviewer_cleanup',
      message: 'Reviewer workspace cleanup is still pending.',
      trials: 1,
    },
    release: { verified: 1, pending_receipt: 0, not_started: 0, unreleased: 0, unverified: 0 },
    review_release: { verified: 0, pending: 1, not_started: 0 },
  });
});

test('an absence proof settles a requested-but-never-launched reviewer cleanup', () => {
  const released = attempt({
    status: 'completed',
    capture_state: 'applied',
    capture_sha256: checkpointSha,
    stop_proof: stopProof,
    release_proof: releaseProof,
    released_at: '2026-01-01T00:03:00Z',
  });
  const result = status({
    execution: execution({ status: 'completed' }),
    attempts: [released],
    reviews: [
      review({
        state: 'failed',
        reviewer: {
          placement_requested: true,
          launch_requested: false,
          identity: null,
          stop_proof: null,
          release_proof: {
            placement: 'absent',
            identity: null,
            workspace_absent: true,
            observed_at: '2026-01-01T00:03:00Z',
          },
        },
      }),
    ],
  });
  expect(result.review_release).toStrictEqual({ verified: 1, pending: 0, not_started: 0 });
  expect(result.wait).toStrictEqual(null);
});

test('missing, mismatched and valid receipts stay distinct', () => {
  const result = status({
    attempts: [
      attempt({ capture_state: 'verified', stop_proof: stopProof, status: 'finalizing' }),
      attempt({
        trial_id: 'scenario-0-coding-agent-0-repeat-2',
        status: 'finalizing',
        capture_state: 'verified',
        pod_identity: { ...identity, uid: '20000000-0000-4000-8000-000000000009' },
        stop_proof: stopProof,
      }),
      attempt({
        trial_id: 'scenario-0-coding-agent-0-repeat-3',
        status: 'finalizing',
        capture_state: 'verified',
      }),
      attempt({
        trial_id: 'scenario-0-coding-agent-0-repeat-4',
        status: 'failed',
        task_may_have_started: false,
        safe_failure: {
          ...noStartProof,
          scope: { ...noStartProof.scope, trial_id: 'scenario-0-coding-agent-0-repeat-4' },
        },
        released_at: '2026-01-01T00:02:00Z',
      }),
      attempt({
        trial_id: 'scenario-0-coding-agent-0-repeat-5',
        status: 'completed',
        capture_state: 'applied',
        capture_sha256: checkpointSha,
        stop_proof: stopProof,
        release_proof: { ...releaseProof, acknowledgement_sha256: 'd'.repeat(64) },
        released_at: '2026-01-01T00:03:00Z',
      }),
    ],
  });
  expect({ stop: result.stop, release: result.release }).toStrictEqual({
    stop: { verified: 2, not_started: 1, unverified: 2 },
    release: { verified: 0, pending_receipt: 0, not_started: 1, unreleased: 3, unverified: 1 },
  });
});

test('a failed trial carries its recorded launch cause', () => {
  const cause = {
    code: 'CHILD_STAGING_FAILED',
    message: 'Child input staging failed; the pod never received its invocation.',
    next: 'Retry the execution; the unverified pod is deleted by UID.',
  };
  const result = status({
    attempts: [
      attempt({
        status: 'failed',
        task_may_have_started: false,
        safe_failure: { ...noStartProof, cause },
      }),
    ],
  });
  expect(result.trial_failures).toStrictEqual([
    { trial_id: attempt().trial_id, attempt: 1, ...cause },
  ]);
});

test('a captured task failure carries its recorded cause', () => {
  const cause = {
    code: 'TRIAL_TASK_EXECUTION_FAILED',
    message: 'NonZeroAgentExitCodeError: Command failed (exit 127): semver 1.2.3',
    next: 'Inspect the retained task evidence for this trial, then retry the execution if its outcome is still needed.',
  };
  const result = status({
    attempts: [
      attempt({
        status: 'failed',
        capture_state: 'applied',
        capture_sha256: checkpointSha,
        stop_proof: stopProof,
        released_at: '2026-01-01T00:03:00Z',
        safe_failure: {
          protocol: 'trial_execution_failed_v1',
          scope: noStartProof.scope,
          cause,
        },
      }),
    ],
  });
  expect(result.trial_failures).toStrictEqual([
    { trial_id: attempt().trial_id, attempt: 1, ...cause },
  ]);
});

test('resolved attempt verdicts are counted without rereading review rows', () => {
  const outcome = (verdict: 'passed' | 'failed' | 'incomplete', trialId: string) => ({
    manifest_sha256: checkpointSha,
    trial_id: trialId,
    attempt: 1,
    grade_sha256: verdict === 'incomplete' ? null : 'e'.repeat(64),
    verdict,
  });
  const saved = (verdict: 'passed' | 'failed' | 'incomplete', trialId: string) => ({
    org_id: id,
    evaluation_id: evaluation,
    execution_id: executionId,
    request_id: request,
    controller_id: controller,
    action_revision: 1,
    protocol: 'controller_saved_trial_head_v1',
    grade_id: '20000000-0000-4000-8000-000000000009',
    trial_id: trialId,
    attempt: 1,
    source_sha256: checkpointSha,
    checkpoint,
    grade_sha256: 'e'.repeat(64),
    verdict,
  });
  const failedTrial = 'scenario-0-coding-agent-0-repeat-2';
  const incompleteTrial = 'scenario-0-coding-agent-0-repeat-3';
  const malformedTrial = 'scenario-0-coding-agent-0-repeat-4';
  const result = status({
    attempts: [
      attempt({
        status: 'completed',
        verdict: 'passed',
        capture_outcome: outcome('passed', attempt().trial_id),
      }),
      attempt({
        trial_id: failedTrial,
        status: 'completed',
        verdict: 'failed',
        saved_outcome: saved('failed', failedTrial),
      }),
      attempt({
        trial_id: incompleteTrial,
        status: 'completed',
        verdict: 'incomplete',
        capture_outcome: outcome('incomplete', incompleteTrial),
      }),
      attempt({
        trial_id: malformedTrial,
        status: 'completed',
        verdict: 'passed',
        capture_outcome: { ...outcome('passed', malformedTrial), verdict: 'bogus' },
      }),
      attempt({ trial_id: 'scenario-0-coding-agent-0-repeat-5', status: 'running' }),
    ],
    reviews: [review({ state: 'verified', checkpoint_sha256: checkpointSha })],
  });
  expect(result.verdicts).toStrictEqual({ passed: 1, failed: 1, incomplete: 3 });
});

test('capture wait requires a verified stop proof scoped to the attempt pod', () => {
  const result = status({
    attempts: [
      attempt({
        status: 'finalizing',
        capture_state: 'verified',
        pod_identity: { ...identity, uid: '20000000-0000-4000-8000-000000000009' },
        stop_proof: stopProof,
      }),
    ],
  });
  expect({ capture: result.capture, stop: result.stop, wait: result.wait }).toStrictEqual({
    capture: { complete: 0, pending: 0, unavailable: 1 },
    stop: { verified: 0, not_started: 0, unverified: 1 },
    wait: {
      code: 'observation_missing',
      message:
        'Retained trials have no stored stop or capture-stage observation; their stop and release cannot be verified from retained state.',
      trials: 1,
    },
  });
});

test('review release and timing come only from current selected review rows', () => {
  const result = status({
    attempts: [attempt({ trial_id: 'a' }), attempt({ trial_id: 'b' }), attempt({ trial_id: 'c' })],
    reviews: [
      review({
        trial_id: 'a',
        state: 'verified',
        checkpoint_sha256: checkpointSha,
        claimed_at: '2026-01-01T00:06:00Z',
        launch_granted_at: '2026-01-01T00:07:00Z',
        grade_committed_at: '2026-01-01T00:08:00Z',
        reviewer: {
          placement_requested: true,
          launch_requested: true,
          identity,
          stop_proof: stopProof,
          release_proof: releaseProof,
        },
      }),
      review({
        trial_id: 'b',
        claimed_at: '2026-01-01T00:06:30Z',
        reviewer: {
          placement_requested: true,
          launch_requested: true,
          identity,
          stop_proof: stopProof,
          release_proof: releaseProof,
        },
      }),
      review({
        trial_id: 'c',
        reviewer: { placement_requested: false, identity: null, release_proof: null },
      }),
      review({
        trial_id: 'a',
        request_id: '20000000-0000-4000-8000-000000000010',
        claimed_at: '2025-12-31T23:00:00Z',
        launch_granted_at: '2025-12-31T23:00:00Z',
        grade_committed_at: '2025-12-31T23:00:00Z',
        reviewer: { placement_requested: true, identity, release_proof: null },
      }),
      review({ trial_id: 'unselected', claimed_at: '2025-12-31T23:00:00Z' }),
    ],
  });
  expect(result.review_release).toStrictEqual({ verified: 1, pending: 1, not_started: 1 });
  expect(result.timings).toStrictEqual({
    requested_at: null,
    started_at: null,
    stopped_at: null,
    captured_at: null,
    released_at: null,
    review_requested_at: '2026-01-01T00:06:00.000Z',
    review_started_at: '2026-01-01T00:07:00.000Z',
    review_committed_at: '2026-01-01T00:08:00.000Z',
  });
});

test('automatic reviews count and manual reviews stay out', () => {
  const result = status({
    attempts: [
      attempt({ trial_id: 'a' }),
      attempt({ trial_id: 'b', attempt: 2 }),
      attempt({ trial_id: 'c', attempt: 3 }),
      attempt({ trial_id: 'd', attempt: 4 }),
    ],
    reviews: [
      review({ trial_id: 'a', state: 'requested', action_state: 'claimed' }),
      review({
        trial_id: 'b',
        state: 'verified',
        automatic: false,
        request_id: '20000000-0000-4000-8000-000000000010',
      }),
      review({ trial_id: 'c', attempt: 3, state: 'queued', automatic: false }),
    ],
  });
  expect(result.automatic_reviews).toStrictEqual({
    total: 2,
    queued: 1,
    requested: 1,
    verified: 0,
    failed: 0,
    cancelled: 0,
    unknown: 0,
  });
  expect(
    status({
      attempts: [attempt({ trial_id: 'd' })],
      reviews: [review({ trial_id: 'd', state: 'failed', automatic: false })],
    }).automatic_reviews,
  ).toStrictEqual({
    total: 1,
    queued: 0,
    requested: 0,
    verified: 0,
    failed: 1,
    cancelled: 0,
    unknown: 0,
  });
});

test('a report head must belong to the current request and exact checkpoint', () => {
  const base = {
    attempts: [attempt({ status: 'completed' })],
    report: { head, checkpoint },
  };
  expect(status(base).report).toMatchObject({ ready: true, status: 'failed' });
  expect(
    status({
      ...base,
      report: {
        ...base.report,
        head: {
          org_id: id,
          execution_id: executionId,
          trial_id: attempt().trial_id,
          attempt: 1,
          request_id: request,
          controller_id: controller,
          controller_epoch: 1,
          action_revision: 1,
          protocol: 'controller_results_v1',
          sequence: 1,
          status: 'completed',
          manifest_sha256: checkpointSha,
          checkpoint,
          stop_proof: stopProof,
        },
      },
    }).report,
  ).toMatchObject({ ready: true, status: 'completed' });
  expect(
    status({
      ...base,
      report: {
        ...base.report,
        head: {
          org_id: id,
          execution_id: executionId,
          trial_id: 'scenario-0-coding-agent-0-repeat-2',
          attempt: 1,
          request_id: request,
          controller_id: controller,
          controller_epoch: 1,
          action_revision: 1,
          protocol: 'controller_results_v1',
          sequence: 1,
          status: 'completed',
          manifest_sha256: checkpointSha,
          checkpoint,
          stop_proof: stopProof,
        },
      },
    }).report,
  ).toMatchObject({ ready: false, status: null });
  expect(
    status({ ...base, report: { ...base.report, head: { ...head, request_id: id } } }).report,
  ).toMatchObject({ ready: false, status: null });
  expect(
    status({
      ...base,
      report: { ...base.report, checkpoint: { ...checkpoint, sha256: 'f'.repeat(64) } },
    }).report,
  ).toMatchObject({ ready: false, status: null });
});

test('durable timings use the earliest and latest recorded facts, never invented values', () => {
  const result = status({
    attempts: [
      attempt({
        claimed_at: '2026-01-01T00:00:00Z',
        start_granted_at: '2026-01-01T00:01:00Z',
        status: 'finalizing',
        capture_state: 'verified',
        stop_proof: stopProof,
      }),
      attempt({
        trial_id: 'scenario-0-coding-agent-0-repeat-2',
        claimed_at: '2026-01-01T00:00:30Z',
        start_granted_at: null,
        status: 'preparing',
        task_may_have_started: false,
      }),
    ],
  });
  expect(result.timings).toStrictEqual({
    requested_at: '2026-01-01T00:00:00.000Z',
    started_at: '2026-01-01T00:01:00.000Z',
    stopped_at: '2026-01-01T00:02:00.000Z',
    captured_at: null,
    released_at: null,
    review_requested_at: null,
    review_started_at: null,
    review_committed_at: null,
  });
  expect(status().timings).toStrictEqual({
    requested_at: null,
    started_at: null,
    stopped_at: null,
    captured_at: null,
    released_at: null,
    review_requested_at: null,
    review_started_at: null,
    review_committed_at: null,
  });
});

test('observation time comes from durable events, not the read clock', () => {
  const input: Partial<Input> = {
    attempts: [
      attempt({
        claimed_at: '2026-01-01T00:00:00Z',
        start_granted_at: '2026-01-01T00:01:00Z',
      }),
    ],
  };
  const first = status(input);
  expect(first.observed_at).toBe('2026-01-01T00:01:00.000Z');
  expect(status(input).observed_at).toBe(first.observed_at);
  expect(status().observed_at).toBeNull();
});

test('a running execution reports capture or review work beyond its top-level state', () => {
  const capturing = status({
    execution: execution({ status: 'running' }),
    attempts: [attempt({ status: 'completed', capture_state: 'verified', stop_proof: stopProof })],
  });
  expect({ stage: capturing.stage, wait: capturing.wait?.code }).toStrictEqual({
    stage: 'finalizing',
    wait: 'awaiting_capture',
  });
  expect(capturing.observed_at).toBe('2026-01-01T00:02:00.000Z');
  const reviewing = status({
    execution: execution({ status: 'running' }),
    attempts: [
      attempt({
        status: 'completed',
        capture_state: 'applied',
        capture_sha256: checkpointSha,
        released_at: '2026-01-01T00:03:00Z',
      }),
    ],
    reviews: [review({ state: 'queued' })],
  });
  expect({ stage: reviewing.stage, wait: reviewing.wait }).toStrictEqual({
    stage: 'finalizing',
    wait: null,
  });
});

test('selected slots without attempts are counted once and only while they can start', () => {
  const queued = status({
    execution: execution({ status: 'queued', selected_trials: selected(4) }),
  });
  expect({
    stage: queued.stage,
    total: queued.total,
    trials: queued.trials,
    capture: queued.capture,
    stop: queued.stop,
    release: queued.release,
  }).toStrictEqual({
    stage: 'queued',
    total: 4,
    trials: {
      queued: 4,
      preparing: 0,
      requested: 0,
      running: 0,
      stopping: 0,
      finalizing: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      unknown: 0,
    },
    capture: { complete: 0, pending: 0, unavailable: 4 },
    stop: { verified: 0, not_started: 0, unverified: 4 },
    release: { verified: 0, pending_receipt: 0, not_started: 0, unreleased: 4, unverified: 0 },
  });

  const partial = status({
    execution: execution({ status: 'running', selected_trials: selected(4) }),
    attempts: [
      attempt({ status: 'running' }),
      attempt({
        trial_id: 'scenario-0-coding-agent-0-repeat-2',
        status: 'completed',
        capture_state: 'applied',
        released_at: '2026-01-01T00:03:00Z',
      }),
    ],
  });
  expect({ stage: partial.stage, total: partial.total, trials: partial.trials }).toStrictEqual({
    stage: 'running',
    total: 4,
    trials: {
      queued: 2,
      preparing: 0,
      requested: 0,
      running: 1,
      stopping: 0,
      finalizing: 0,
      completed: 1,
      failed: 0,
      cancelled: 0,
      unknown: 0,
    },
  });
});

test('terminal preparation failure and cancellation freeze unmaterialized slots', () => {
  const failed = status({
    execution: execution({ status: 'failed', selected_trials: selected(4) }),
    unmaterialized: 'failed',
  });
  expect({
    stage: failed.stage,
    total: failed.total,
    trials: failed.trials,
    stop: failed.stop,
    release: failed.release,
  }).toStrictEqual({
    stage: 'failed',
    total: 4,
    trials: {
      queued: 0,
      preparing: 0,
      requested: 0,
      running: 0,
      stopping: 0,
      finalizing: 0,
      completed: 0,
      failed: 4,
      cancelled: 0,
      unknown: 0,
    },
    stop: { verified: 0, not_started: 4, unverified: 0 },
    release: { verified: 0, pending_receipt: 0, not_started: 4, unreleased: 0, unverified: 0 },
  });

  const cancelled = status({
    execution: execution({
      status: 'cancelled',
      cancel_requested_at: '2026-01-01T00:05:00Z',
      selected_trials: selected(4),
    }),
    unmaterialized: 'cancelled',
  });
  expect({
    stage: cancelled.stage,
    total: cancelled.total,
    trials: cancelled.trials,
  }).toStrictEqual({
    stage: 'cancelled',
    total: 4,
    trials: {
      queued: 0,
      preparing: 0,
      requested: 0,
      running: 0,
      stopping: 0,
      finalizing: 0,
      completed: 0,
      failed: 0,
      cancelled: 4,
      unknown: 0,
    },
  });

  const partialFailure = status({
    execution: execution({ status: 'failed', selected_trials: selected(3) }),
    attempts: [attempt({ status: 'completed' })],
    unmaterialized: 'failed',
  });
  expect({
    stage: partialFailure.stage,
    total: partialFailure.total,
    trials: partialFailure.trials,
  }).toStrictEqual({
    stage: 'failed',
    total: 3,
    trials: {
      queued: 0,
      preparing: 0,
      requested: 0,
      running: 0,
      stopping: 0,
      finalizing: 0,
      completed: 1,
      failed: 2,
      cancelled: 0,
      unknown: 0,
    },
  });
});

test('a partial cancellation with released attempts does not stay stopping', () => {
  const result = status({
    execution: execution({
      status: 'cancelled',
      cancel_requested_at: '2026-01-01T00:05:00Z',
      selected_trials: selected(4),
    }),
    attempts: [
      attempt({
        status: 'completed',
        capture_state: 'applied',
        released_at: '2026-01-01T00:03:00Z',
      }),
      attempt({
        trial_id: 'scenario-0-coding-agent-0-repeat-2',
        status: 'completed',
        capture_state: 'applied',
        released_at: '2026-01-01T00:03:30Z',
      }),
    ],
    unmaterialized: 'cancelled',
  });
  expect({
    stage: result.stage,
    total: result.total,
    trials: result.trials,
    release: result.release,
  }).toStrictEqual({
    stage: 'cancelled',
    total: 4,
    trials: {
      queued: 0,
      preparing: 0,
      requested: 0,
      running: 0,
      stopping: 0,
      finalizing: 0,
      completed: 2,
      failed: 0,
      cancelled: 2,
      unknown: 0,
    },
    release: { verified: 0, pending_receipt: 0, not_started: 2, unreleased: 0, unverified: 2 },
  });
});

test('retrying the same read is deterministic and old responses keep their shape', () => {
  const input: Partial<Input> = {
    attempts: [attempt({ status: 'completed', capture_state: 'applied' })],
  };
  expect(status(input)).toStrictEqual(status(input));
  expect(executionSchema.shape.kubernetes_status.parse(undefined)).toBeUndefined();
  const current = status();
  expect(
    kubernetesExecutionStatusSchema.parse({
      ...current,
      review_release: undefined,
      timings: {
        ...current.timings,
        review_requested_at: undefined,
        review_started_at: undefined,
        review_committed_at: undefined,
      },
    }),
  ).toStrictEqual(current);
});

test('a failed preparation is reported with its stable code and reason', () => {
  const preparation_failure = {
    code: 'PREPARATION_INTERFACE_UNSUPPORTED',
    message: 'Plugin evals cannot run here yet.',
    next: 'Use a CLI eval.',
  };
  expect(status({ preparation_failure }).preparation_failure).toStrictEqual(preparation_failure);
  expect(status().preparation_failure).toBeNull();
});

test('queued trials held by the machine report a stable capacity wait that clears once admitted', () => {
  const capacity_wait = { limit: 'memory' as const, per_trial_mib: 1792 };
  const queued = status({
    execution: execution({ selected_trials: selected(5) }),
    attempts: selected(2).map((trial) => attempt({ trial_id: trial.trial_id })),
    capacity_wait,
  });
  expect(queued.wait).toStrictEqual({
    code: 'machine_capacity',
    message:
      'waiting for machine capacity: 2 of 5 trials running; each trial reserves ~1.8 GiB of memory; memory is the limit — free memory or lower settings.concurrency.',
    trials: 3,
  });
  const admitted = status({
    execution: execution({ selected_trials: selected(5) }),
    attempts: selected(5).map((trial) => attempt({ trial_id: trial.trial_id })),
    capacity_wait,
  });
  expect(admitted.wait).toBeNull();
  expect(
    status({ execution: execution({ selected_trials: selected(5) }), attempts: [attempt()] }).wait,
  ).toBeNull();
});

test('a disk-bound capacity wait names disk, not a memory reservation', () => {
  expect(
    status({
      execution: execution({ selected_trials: selected(2) }),
      attempts: [attempt()],
      capacity_wait: { limit: 'disk', per_trial_mib: 1792 },
    }).wait?.message,
  ).toBe(
    'waiting for machine capacity: 1 of 2 trials running; disk is the limit — free disk or lower settings.concurrency.',
  );
});
