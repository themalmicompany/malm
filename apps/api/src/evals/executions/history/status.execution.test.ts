import { expect, test } from 'vitest';
import { executionSchema, kubernetesExecutionStatusSchema } from '@malm/eval-contracts';
import {
  id,
  request,
  executionId,
  controller,
  checkpointSha,
  checkpoint,
  execution,
  attempt,
  review,
  stopProof,
  head,
  selected,
  status,
  type Input,
} from './status.fixture.ts';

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
