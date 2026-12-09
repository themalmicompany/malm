import type * as Account from '../../account.ts';
import type * as ExecutionAccess from './access.ts';
import { expect, beforeEach, test, vi } from 'vitest';

const boundary = vi.hoisted(() => ({ account: vi.fn(), execution: vi.fn(), evidence: vi.fn() }));
vi.mock('../../account.ts', async (original) => ({
  ...(await original<typeof Account>()),
  loadAccount: boundary.account,
}));
vi.mock('./access.ts', async (original) => ({
  ...(await original<typeof ExecutionAccess>()),
  readExecution: boundary.execution,
  executionReadError: (error: Error) => error,
}));
vi.mock('../results/context.ts', () => ({
  loadEvidence: boundary.evidence,
  unchanged: vi.fn(),
}));

import { watchExecution } from './watch.ts';
import { readResults } from '../results/results.ts';

const id = '20000000-0000-4000-8000-000000000001';
const next = '20000000-0000-4000-8000-000000000002';
const account = { profile: 'fixture', allowLoopbackHttp: false };
const execution = {
  id: id,
  evaluation_id: id,
  status: 'completed',
  selected_trials: [],
  cancel_requested_at: null,
  work_request: { request_id: id, action_revision: 1, action: 'execute' },
};

const summary = {
  evaluation_id: id,
  execution_id: id,
  request_id: id,
  action: 'execute',
  status: 'completed',
  selected_trials: 0,
  cancel_requested_at: null,
  observation: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  boundary.account.mockResolvedValue({
    origin: 'https://fixture.invalid',
    profile: 'fixture',
    identity: { organization: { id } },
  });
  boundary.execution.mockResolvedValue(execution);
  boundary.evidence.mockResolvedValue({
    execution,
    manifest: null,
    hash: null,
    current: false,
    source: null,
  });
});

test.each([
  { request_id: next, action_revision: 2 },
  { request_id: id, action_revision: 2 },
])('a changed result action cannot supply the watched action verdict: %j', async (work_request) => {
  boundary.evidence.mockResolvedValue({
    execution: { ...execution, work_request },
    manifest: null,
  });
  expect(await watchExecution(account, { evaluation: id, execution: id })).toStrictEqual({
    data: {
      execution: summary,
      observation: {
        reason: 'action_changed',
        grading: 'not_checked',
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
      },
    },
    exitCode: 3,
  });
});

test('a changed request never replaces the last accepted watch snapshot', async () => {
  vi.useFakeTimers();
  boundary.execution
    .mockResolvedValueOnce({ ...execution, status: 'running' })
    .mockResolvedValueOnce({
      ...execution,
      status: 'completed',
      work_request: { request_id: next, action_revision: 2, action: 'execute' },
      kubernetes_status: { stage: 'completed' },
    });
  try {
    const observed = watchExecution(account, {
      evaluation: id,
      execution: id,
      request: id,
      interval: 1,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await observed).toStrictEqual({
      data: {
        execution: { ...summary, status: 'running' },
        observation: {
          reason: 'action_changed',
          grading: 'not_checked',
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
        },
      },
      exitCode: 3,
    });
  } finally {
    vi.useRealTimers();
  }
});

test('result reads always identify their action and preserve an incomplete verdict', async () => {
  expect(
    await readResults(
      account,
      { evaluation: id, execution: id, check: true },
      { expectedAction: execution.work_request },
    ),
  ).toStrictEqual({
    data: {
      evaluation_id: id,
      execution_id: id,
      current_request_id: id,
      action_revision: 1,
      status: 'completed',
      checkpoint_sha256: null,
      evidence: 'unavailable',
      verdict: 'incomplete',
      trials: [],
      process_stop: 'unverified',
    },
    exitCode: 3,
  });
});

test.each([
  {
    name: 'verified',
    stop: { verified: 2, not_started: 0, unverified: 0 },
    process_stop: 'verified',
  },
  {
    name: 'verified with not-started trials',
    stop: { verified: 2, not_started: 1, unverified: 0 },
    process_stop: 'verified',
  },
  {
    name: 'not started',
    stop: { verified: 0, not_started: 2, unverified: 0 },
    process_stop: 'not_started',
  },
  {
    name: 'partial stop proof',
    stop: { verified: 1, not_started: 0, unverified: 1 },
    process_stop: 'unverified',
  },
  {
    name: 'no recorded attempts',
    stop: { verified: 0, not_started: 0, unverified: 0 },
    process_stop: 'unverified',
  },
  {
    name: 'no stop proof',
    stop: { verified: 0, not_started: 0, unverified: 2 },
    process_stop: 'unverified',
  },
  {
    name: 'reviewer cleanup pending',
    stop: { verified: 2, not_started: 0, unverified: 0 },
    process_stop: 'unverified',
    pending: 1,
  },
])(
  'results derive process_stop from stop evidence: $name',
  async ({ stop, process_stop, pending = 0 }) => {
    boundary.evidence.mockResolvedValue({
      execution: {
        ...execution,
        kubernetes_status: {
          stop,
          review_release: { verified: 0, pending, not_started: 0 },
          trial_failures: [],
        },
      },
      manifest: null,
      hash: null,
      current: false,
      source: null,
    });
    expect(
      await readResults(
        account,
        { evaluation: id, execution: id, check: true },
        { expectedAction: execution.work_request },
      ),
    ).toStrictEqual({
      data: {
        evaluation_id: id,
        execution_id: id,
        current_request_id: id,
        action_revision: 1,
        status: 'completed',
        checkpoint_sha256: null,
        evidence: 'unavailable',
        verdict: 'incomplete',
        trials: [],
        process_stop,
      },
      exitCode: 3,
    });
  },
);

test('result reads carry each recorded trial launch cause', async () => {
  const cause = {
    trial_id: id,
    attempt: 1,
    code: 'CHILD_STAGING_FAILED',
    message: 'Child input staging failed; the pod never received its invocation.',
    next: 'Retry the execution; the unverified pod is deleted by UID.',
  };
  boundary.evidence.mockResolvedValue({
    execution: {
      ...execution,
      kubernetes_status: {
        stop: { verified: 0, not_started: 1, unverified: 0 },
        review_release: { verified: 0, pending: 0, not_started: 0 },
        trial_failures: [cause],
      },
    },
    manifest: null,
    hash: null,
    current: false,
    source: null,
  });
  const result = await readResults(
    account,
    { evaluation: id, execution: id, check: true },
    { expectedAction: execution.work_request },
  );
  expect('trial_failures' in result.data ? result.data.trial_failures : undefined).toStrictEqual([
    cause,
  ]);
});

test('an incomplete terminal watch without judge guidance points to saved results', async () => {
  const result = await watchExecution(account, { evaluation: id, execution: id });
  expect(result).toStrictEqual({
    data: {
      execution: summary,
      observation: {
        reason: 'terminal',
        grading: 'incomplete',
        resource_release: 'unverified',
        message: 'Execution finished with incomplete grading. Read the saved results for details.',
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
            'results',
            '--evaluation',
            id,
            '--execution',
            id,
          ],
          cwd: process.cwd(),
        },
      },
    },
    exitCode: 3,
  });
});

test('a terminal execution reporting a missing observation with no pending cleanup ends unverified', async () => {
  const kubernetes_status = {
    observed_at: null,
    stage: 'completed' as const,
    total: 1,
    wait: {
      code: 'observation_missing' as const,
      message: 'Retained attempts have no stored stop or capture observation.',
      trials: 1,
    },
    trials: {
      queued: 0,
      preparing: 0,
      requested: 0,
      running: 0,
      stopping: 0,
      finalizing: 0,
      completed: 1,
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
    capture: { complete: 1, pending: 0, unavailable: 0 },
    stop: { verified: 1, not_started: 0, unverified: 0 },
    release: {
      verified: 1,
      pending_receipt: 0,
      not_started: 0,
      unreleased: 0,
      unverified: 0,
    },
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
  boundary.execution.mockResolvedValue({ ...execution, kubernetes_status });
  const result = await watchExecution(account, { evaluation: id, execution: id });
  expect(boundary.execution).toHaveBeenCalledTimes(1);
  expect(result).toStrictEqual({
    data: {
      execution: { ...summary, kubernetes_status },
      observation: {
        reason: 'terminal',
        grading: 'incomplete',
        resource_release: 'unverified',
        message: 'Execution finished with incomplete grading. Read the saved results for details.',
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
            'results',
            '--evaluation',
            id,
            '--execution',
            id,
          ],
          cwd: process.cwd(),
        },
      },
    },
    exitCode: 3,
  });
});

test('a watch timeout preserves the last stage and same-request continuation without cancelling work', async () => {
  vi.useFakeTimers();
  boundary.execution.mockResolvedValue({ ...execution, status: 'preparing' });
  try {
    const observed = watchExecution(account, { evaluation: id, execution: id, timeout: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    const result = await observed;
    expect(result).toStrictEqual({
      data: {
        execution: { ...summary, status: 'preparing' },
        observation: {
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
        },
      },
      exitCode: 1,
    });
  } finally {
    vi.useRealTimers();
  }
});

test('a cancelled execution with every stop and release verified reports the release and exits 3', async () => {
  const kubernetes_status = {
    stage: 'cancelled',
    total: 1,
    wait: null,
    release: { verified: 1, pending_receipt: 0, not_started: 0, unreleased: 0, unverified: 0 },
    review_release: { verified: 0, pending: 0, not_started: 0 },
  };
  boundary.execution.mockResolvedValue({
    ...execution,
    status: 'cancelled',
    cancel_requested_at: '2026-12-07T08:00:00.000Z',
    kubernetes_status,
  });
  const result = await watchExecution(account, { evaluation: id, execution: id });
  expect(result.exitCode).toBe(3);
  expect(result.data.observation.reason).toBe('terminal');
  expect(result.data.observation.resource_release).toBe('acknowledged');
});

test.each([
  { release: { verified: 0, pending_receipt: 1, not_started: 0, unreleased: 0, unverified: 0 } },
  { release: { verified: 1, pending_receipt: 0, not_started: 0, unreleased: 0, unverified: 0 } },
])(
  'a release with pending receipt or reviewer cleanup stays unverified: %j',
  async ({ release }) => {
    vi.useFakeTimers();
    const kubernetes_status = {
      stage: 'cancelled',
      total: 1,
      wait: null,
      release,
      review_release: { verified: 0, pending: release.verified, not_started: 0 },
    };
    boundary.execution.mockResolvedValue({ ...execution, status: 'cancelled', kubernetes_status });
    try {
      const result = await watchExecution(account, { evaluation: id, execution: id, timeout: 1 });
      expect(result.data.observation.resource_release).toBe('unverified');
    } finally {
      vi.useRealTimers();
    }
  },
);
