import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import './runtime-group-mocks.fixture.ts';
import { host } from './runtime-group-host.fixture.ts';
import {
  completeGroup,
  config,
  declaring,
  dispatchStarts,
  failed,
  ordinary,
  pool,
  replies,
  resetHost,
  scopes,
  store,
} from './runtime-group.fixture.ts';
import { ApiError } from '@malm/contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { controllerTrialLeaseMs } from './lease.ts';
import { runControllerTrials } from './runtime.ts';

beforeEach(resetHost);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await pool.$client.end();
});

const deferred = () => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return {
    promise,
    resolve: () => {
      resolve(undefined);
    },
  };
};

const runGroup = () =>
  runControllerTrials({
    config,
    pool,
    store,
    claims: scopes.map((scope) => ({
      scope,
      claimedAt: scope === ordinary ? 0 : performance.now(),
    })),
    shutdown: new AbortController().signal,
    waitForPlacement: () => Promise.resolve(),
    stdio: true,
  });

const stoppedTrials = () =>
  host.kubernetesControl.mock.calls
    .filter(([, request]) => request.operation === 'stop')
    .map(([, request]) => request.scope?.trial_id);

const renewalsFor = (scope: ControllerScope) =>
  host.renewTrialLease.mock.calls.filter(([, owned]) => owned === scope).length;

const holdChild = () => {
  const started = deferred();
  const exit = deferred();
  host.runBoundedChild.mockImplementation(async (_config, input) => {
    await dispatchStarts(input);
    started.resolve();
    await exit.promise;
    return completeGroup();
  });
  return { started: started.promise, finish: exit.resolve };
};

test('a transient first renewal logs and retries without stopping any member', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  host.renewTrialLease.mockImplementation((_pool, scope) =>
    scope === ordinary && renewalsFor(ordinary) === 1
      ? Promise.reject(new Error('connection reset'))
      : Promise.resolve(true),
  );
  const child = holdChild();
  const runtime = runGroup();
  await child.started;
  await vi.advanceTimersByTimeAsync(10_000);
  const stopped = stoppedTrials();
  child.finish();
  await expect(runtime).resolves.toBeUndefined();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied', 'granted', 'granted']);
  expect(renewalsFor(ordinary)).toBe(2);
  expect(renewalsFor(declaring)).toBe(2);
  expect(stopped).toStrictEqual([]);
  expect(logged.mock.calls).toStrictEqual([
    [
      JSON.stringify({
        event: 'controller_trial_lease_renewal_failed',
        trial_id: ordinary.trial_id,
        attempt: ordinary.attempt,
      }),
    ],
  ]);
});

test('a stale renewal stops only that member immediately', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  host.renewTrialLease.mockImplementation((_pool, scope) =>
    scope === ordinary && renewalsFor(ordinary) === 2
      ? Promise.reject(new ApiError(409, 'TRIAL_SCOPE_STALE', 'Controller ownership changed.'))
      : Promise.resolve(true),
  );
  const child = holdChild();
  const runtime = runGroup();
  await child.started;
  await vi.advanceTimersByTimeAsync(10_000);
  const stopped = stoppedTrials();
  child.finish();
  await expect(runtime).resolves.toBeUndefined();

  expect(stopped).toStrictEqual([ordinary.trial_id]);
  expect(renewalsFor(declaring)).toBe(2);
  expect(logged.mock.calls[0]?.[0]).toContain('controller_trial_lease_refused');
});

test('the claim deadline stops a running member during its pending first renewal', async () => {
  const setup = deferred();
  const renewal = deferred();
  host.controllerTargetCredentials.mockImplementationOnce(async (_config, _pool, scope) => {
    await setup.promise;
    return { scope, environment: {}, candidate_env: [], secrets: [], policy: [], egress: [] };
  });
  host.renewTrialLease.mockImplementation((_pool, scope) =>
    scope === ordinary ? renewal.promise.then(() => true) : Promise.resolve(true),
  );
  await vi.advanceTimersByTimeAsync(50_000); // Other claims consumed part of the window.
  const child = holdChild();
  const runtime = runGroup();
  await vi.advanceTimersByTimeAsync(40_000); // Credential setup consumed more of it.
  setup.resolve();
  await child.started;
  await vi.advanceTimersByTimeAsync(controllerTrialLeaseMs - 90_000 - 10_000 - 1);
  const beforeDeadline = stoppedTrials();
  await vi.advanceTimersByTimeAsync(1);
  const atDeadline = stoppedTrials();
  const siblingRenewals = renewalsFor(declaring);
  renewal.resolve(); // A successful late reply must not restart this heartbeat.
  await vi.advanceTimersByTimeAsync(10_000);
  child.finish();
  await expect(runtime).resolves.toBeUndefined();

  expect(beforeDeadline).toStrictEqual([]);
  expect(atDeadline).toStrictEqual([ordinary.trial_id]);
  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied', 'granted', 'granted']);
  expect(renewalsFor(ordinary)).toBe(1);
  expect(siblingRenewals).toBe(3);
  expect(renewalsFor(declaring)).toBeGreaterThan(siblingRenewals);
});

test('a placement reply after the deadline is denied and stopped while renewal is pending', async () => {
  const placing = deferred();
  const placement = deferred();
  const renewal = deferred();
  const place = host.place.getMockImplementation();
  host.place.mockImplementation(async (input) => {
    if (input.scope === ordinary) {
      placing.resolve();
      await placement.promise;
    }
    return place?.(input);
  });
  host.renewTrialLease.mockImplementation((_pool, scope) =>
    scope === ordinary ? renewal.promise.then(() => true) : Promise.resolve(true),
  );
  const runtime = runGroup();
  await placing.promise;
  await vi.advanceTimersByTimeAsync(controllerTrialLeaseMs - 10_000);
  placement.resolve();
  // Cleanup completes even though renewal has yet to reply.
  await expect(runtime).resolves.toBeUndefined();
  renewal.resolve();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied', 'denied', 'granted']);
  expect(stoppedTrials()).toStrictEqual([ordinary.trial_id, declaring.trial_id]);
  expect(renewalsFor(declaring)).toBeGreaterThan(1);
});

test('an expired claim after setup is denied before placement', async () => {
  await vi.advanceTimersByTimeAsync(controllerTrialLeaseMs);
  await expect(runGroup()).resolves.toBeUndefined();

  expect(replies.map((reply) => reply.status)).toStrictEqual(['denied', 'denied', 'granted']);
  expect(host.place.mock.calls.map(([input]) => input.scope.trial_id)).toStrictEqual([
    failed.trial_id,
    declaring.trial_id,
  ]);
  expect(renewalsFor(ordinary)).toBe(0);
});
