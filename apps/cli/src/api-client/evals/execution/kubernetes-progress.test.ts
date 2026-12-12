import type * as Account from '../../account.ts';
import type * as ExecutionAccess from './access.ts';
import { expect, beforeEach, test, vi } from 'vitest';

const boundary = vi.hoisted(() => ({ account: vi.fn(), execution: vi.fn(), results: vi.fn() }));
vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: boundary.account,
}));
vi.mock('./access.ts', async (original) => ({
  ...(await original<typeof ExecutionAccess>()),
  readExecution: boundary.execution,
  executionReadError: (error: Error) => error,
}));
vi.mock('../results/results.ts', () => ({
  readResults: boundary.results,
}));

import { kubernetesProgressLine, kubernetesStatusFields } from './status.ts';
import { watchExecution } from './watch.ts';

const id = '20000000-0000-4000-8000-000000000001';
const account = { profile: 'fixture', allowLoopbackHttp: false };
const status = {
  observed_at: '2026-11-24T10:00:00.000Z',
  stage: 'running' as const,
  total: 5,
  wait: {
    code: 'awaiting_capture' as const,
    message: 'Trial evidence capture is still pending.',
    trials: 2,
  },
  trial_failures: [],
  preparation_failure: null,
  execution_failure: null,
  trials: {
    queued: 1,
    preparing: 0,
    requested: 1,
    running: 1,
    stopping: 0,
    finalizing: 0,
    completed: 2,
    failed: 0,
    cancelled: 0,
    unknown: 0,
  },
  automatic_reviews: {
    total: 5,
    queued: 1,
    requested: 1,
    verified: 2,
    failed: 1,
    cancelled: 0,
    unknown: 0,
  },
  verdicts: { passed: 2, failed: 0, incomplete: 3 },
  capture: { complete: 2, pending: 2, unavailable: 1 },
  stop: { verified: 2, not_started: 2, unverified: 1 },
  release: {
    verified: 2,
    pending_receipt: 0,
    not_started: 2,
    unreleased: 1,
    unverified: 0,
  },
  review_release: { verified: 2, pending: 0, not_started: 3 },
  report: { ready: false, status: null },
  timings: {
    requested_at: '2026-11-24T09:59:00.000Z',
    started_at: '2026-11-24T09:59:10.000Z',
    stopped_at: null,
    captured_at: null,
    released_at: null,
    review_requested_at: null,
    review_started_at: null,
    review_committed_at: null,
  },
};
const execution = {
  execution_id: id,
  evaluation_id: id,
  status: 'running',
  selected_trials: [],
  cancel_requested_at: null,
  work_request: { request_id: id, action_revision: 1, action: 'execute' },
  kubernetes_status: status,
};

beforeEach(() => {
  vi.clearAllMocks();
  boundary.account.mockResolvedValue({
    origin: 'https://fixture.invalid',
    profile: 'fixture',
    identity: { organization: { id } },
  });
  boundary.execution.mockResolvedValue(execution);
});

test('Kubernetes status renders trial, review and wait progress in one line', () => {
  expect(kubernetesProgressLine(status)).toBe(
    'running: 2/5 trials done · 1 running, 1 requested, 1 queued · 2/5 reviews verified, 2 pending, 1 not verified · Trial evidence capture is still pending. (2 trials)',
  );
});

test('Kubernetes status fields report stage, trials, reviews, report readiness and wait', () => {
  expect(kubernetesStatusFields(status)).toStrictEqual([
    ['Stage', 'running'],
    ['Trials', '2/5 done · 1 running, 1 requested, 1 queued'],
    ['Reviews', '2/5 reviews verified, 2 pending, 1 not verified'],
    ['Report', 'Not ready'],
    ['Waiting', 'Trial evidence capture is still pending. (2 trials)'],
  ]);
});

test('a queued execution before the controller observes it renders without a wait', () => {
  const queued = {
    ...status,
    observed_at: null,
    stage: 'queued' as const,
    total: 1,
    wait: null,
    trials: {
      queued: 1,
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
    automatic_reviews: {
      total: 0,
      queued: 0,
      requested: 0,
      verified: 0,
      failed: 0,
      cancelled: 0,
      unknown: 0,
    },
    verdicts: { passed: 0, failed: 0, incomplete: 1 },
    capture: { complete: 0, pending: 0, unavailable: 1 },
    stop: { verified: 0, not_started: 0, unverified: 1 },
    release: { verified: 0, pending_receipt: 0, not_started: 0, unreleased: 1, unverified: 0 },
    review_release: { verified: 0, pending: 0, not_started: 0 },
    report: { ready: false, status: null },
    timings: {
      requested_at: null,
      started_at: null,
      stopped_at: null,
      captured_at: null,
      released_at: null,
      review_requested_at: null,
      review_started_at: null,
      review_committed_at: null,
    },
  };
  expect(kubernetesProgressLine(queued)).toBe('queued: 0/1 trials done · 1 queued');
  expect(kubernetesStatusFields(queued)).toStrictEqual([
    ['Stage', 'queued'],
    ['Trials', '0/1 done · 1 queued'],
    ['Report', 'Not ready'],
  ]);
});

test('Kubernetes status omits review counts when no automatic reviews were selected', () => {
  expect(
    kubernetesStatusFields({
      ...status,
      automatic_reviews: {
        total: 0,
        queued: 0,
        requested: 0,
        verified: 0,
        failed: 0,
        cancelled: 0,
        unknown: 0,
      },
      review_release: { verified: 0, pending: 0, not_started: 0 },
      wait: null,
    }),
  ).toStrictEqual([
    ['Stage', 'running'],
    ['Trials', '2/5 done · 1 running, 1 requested, 1 queued'],
    ['Report', 'Not ready'],
  ]);
});

test('Kubernetes status keeps uncertain reviews distinct from pending work', () => {
  expect(
    kubernetesStatusFields({
      ...status,
      automatic_reviews: {
        ...status.automatic_reviews,
        requested: 0,
        unknown: 1,
      },
    }),
  ).toStrictEqual([
    ['Stage', 'running'],
    ['Trials', '2/5 done · 1 running, 1 requested, 1 queued'],
    ['Reviews', '2/5 reviews verified, 1 pending, 1 uncertain, 1 not verified'],
    ['Report', 'Not ready'],
    ['Waiting', 'Trial evidence capture is still pending. (2 trials)'],
  ]);
});

test('Kubernetes status names a failed report instead of claiming readiness', () => {
  expect(
    kubernetesStatusFields({ ...status, report: { ready: true, status: 'failed' } }),
  ).toStrictEqual([
    ['Stage', 'running'],
    ['Trials', '2/5 done · 1 running, 1 requested, 1 queued'],
    ['Reviews', '2/5 reviews verified, 2 pending, 1 not verified'],
    ['Report', 'Ready · failed'],
    ['Waiting', 'Trial evidence capture is still pending. (2 trials)'],
  ]);
});

test('watch requests the status view and preserves timeout and same-request continuation', async () => {
  const observed: unknown[] = [];
  const reading = watchExecution(
    account,
    { evaluation: id, execution: id, timeout: 1 },
    {
      onUpdate: (update) => {
        observed.push(update.kubernetes_status);
      },
    },
  );
  const result = await reading;
  expect(boundary.execution).toHaveBeenCalledTimes(1);
  expect(boundary.execution).toHaveBeenCalledWith(
    expect.anything(),
    { evaluation: id, execution: id },
    expect.anything(),
    { captureWait: true, captureStatus: true },
  );
  expect(observed[0]).toStrictEqual(status);
  expect(result.exitCode).toBe(1);
  expect(result.data.execution).toMatchObject({ kubernetes_status: status });
  expect(result.data.observation).toStrictEqual({
    reason: 'timeout',
    grading: 'not_checked',
    resource_release: 'unverified',
    message:
      'Observation timed out; execution may still be running. This command did not cancel or resubmit work.',
    next_action: {
      argv: [
        'malm',
        '--api-origin',
        'https://fixture.invalid',
        '--profile',
        'fixture',
        '--org',
        id,
        'execution',
        'watch',
        '--evaluation',
        id,
        '--execution',
        id,
        '--request',
        id,
      ],
      cwd: process.cwd(),
    },
  });
});

test('watch keeps observing a terminal execution while cleanup is explicitly pending', async () => {
  vi.useFakeTimers();
  boundary.execution.mockResolvedValue({
    ...execution,
    status: 'completed',
    kubernetes_status: {
      ...status,
      stage: 'finalizing',
      wait: {
        code: 'awaiting_receipt',
        message:
          'Trial release is committed; the release acknowledgement receipt is still pending.',
        trials: 1,
      },
    },
  });
  try {
    const observed = watchExecution(account, {
      evaluation: id,
      execution: id,
      interval: 1,
      timeout: 1,
    });
    await vi.advanceTimersByTimeAsync(1000);
    const result = await observed;
    expect(boundary.execution).toHaveBeenCalledTimes(1);
    expect(boundary.results).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(1);
    expect(result.data.execution).toMatchObject({
      status: 'completed',
      kubernetes_status: { wait: { code: 'awaiting_receipt' } },
    });
    expect(result.data.observation).toMatchObject({ reason: 'timeout', grading: 'not_checked' });
  } finally {
    vi.useRealTimers();
  }
});

test('watch does not wait on report readiness without an explicit cleanup wait', async () => {
  boundary.execution.mockResolvedValue({
    ...execution,
    status: 'completed',
    kubernetes_status: {
      ...status,
      stage: 'completed',
      wait: null,
      report: { ready: false, status: null },
    },
  });
  boundary.results.mockResolvedValue({ data: { verdict: 'passed' }, exitCode: 0 });
  const result = await watchExecution(account, { evaluation: id, execution: id });
  expect(boundary.results).toHaveBeenCalledTimes(1);
  expect(result.exitCode).toBe(0);
  expect(result.data.observation).toStrictEqual({
    reason: 'terminal',
    grading: 'passed',
    resource_release: 'unverified',
    message: 'Observation ended; execution outcome and grade remain separate.',
    next_action: {
      argv: [
        'malm',
        '--api-origin',
        'https://fixture.invalid',
        '--profile',
        'fixture',
        '--org',
        id,
        'execution',
        'watch',
        '--evaluation',
        id,
        '--execution',
        id,
        '--request',
        id,
      ],
      cwd: process.cwd(),
    },
  });
});

test('Kubernetes status fields name a failed preparation with its code, reason and next step', () => {
  expect(
    kubernetesStatusFields({
      ...status,
      preparation_failure: {
        code: 'PREPARATION_INTERFACE_UNSUPPORTED',
        message: 'Plugin evals cannot run here yet.',
        next: 'Use a CLI eval.',
      },
    }).at(-1),
  ).toStrictEqual([
    'Preparation failed',
    'PREPARATION_INTERFACE_UNSUPPORTED: Plugin evals cannot run here yet. Next: Use a CLI eval.',
  ]);
});

test('a capacity wait renders its server explanation once, without a duplicate trial count', () => {
  const message =
    'waiting for machine capacity: 1 of 5 trials running; each trial reserves ~1.8 GiB of memory; memory is the limit — free memory or lower settings.concurrency.';
  const held = { ...status, wait: { code: 'machine_capacity' as const, message, trials: 4 } };
  expect(kubernetesProgressLine(held)).toContain(` · ${message}`);
  expect(kubernetesProgressLine(held).endsWith('concurrency.')).toBe(true);
  expect(kubernetesStatusFields(held).at(-1)).toStrictEqual(['Waiting', message]);
});
