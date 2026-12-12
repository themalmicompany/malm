import { expect, test } from 'vitest';
import {
  id,
  request,
  executionId,
  controller,
  evaluation,
  checkpointSha,
  identity,
  checkpoint,
  execution,
  attempt,
  review,
  stopProof,
  releaseProof,
  releaseWire,
  noStartProof,
  head,
  status,
} from './status.fixture.ts';
import { kubernetesProofRecord } from '../controller/sandbox/kubernetes.ts';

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
          release_proof: kubernetesProofRecord({
            placement: 'absent',
            identity: null,
            workspace_absent: true,
            observed_at: '2026-01-01T00:03:00Z',
          }),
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
        sandbox: { ...identity, id: '20000000-0000-4000-8000-000000000009' },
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
        release_proof: kubernetesProofRecord({
          ...releaseWire,
          acknowledgement_sha256: 'd'.repeat(64),
        }),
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
        sandbox: { ...identity, id: '20000000-0000-4000-8000-000000000009' },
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
