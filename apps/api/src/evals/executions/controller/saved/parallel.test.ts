import { expect, test } from 'vitest';
import { runSavedReviewers } from './parallel.ts';

type ReviewGate = {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
};

/** A review the test settles by hand, so ordering never depends on timing. */
const gate = (): ReviewGate => {
  let settlePromise: () => void = () => {};
  let failPromise: (error: unknown) => void = () => {};
  const promise = new Promise<void>((resolve, reject) => {
    settlePromise = resolve;
    failPromise = reject;
  });
  return {
    promise,
    resolve: () => {
      settlePromise();
    },
    reject: (error: unknown) => {
      failPromise(error);
    },
  };
};

/** Drain every pending microtask chain without waiting on a timer. */
const drain = async () => {
  for (let turn = 0; turn < 4; turn += 1) {
    await Promise.resolve();
  }
};

const pending = (gates: Map<number, ReviewGate>, trial: number) => {
  const found = gates.get(trial);
  if (!found) {
    throw new Error(`trial ${String(trial)} never started a review`);
  }
  return found;
};

test('keeps at most concurrency reviews in flight', async () => {
  const gates = new Map<number, ReviewGate>();
  const started: number[] = [];
  let inFlight = 0;
  let peak = 0;

  const review = (trial: number) => {
    started.push(trial);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    const reviewGate = gate();
    gates.set(trial, reviewGate);
    return reviewGate.promise.finally(() => {
      inFlight -= 1;
    });
  };
  const stop = () => Promise.reject(new Error('unexpected stop'));

  const run = runSavedReviewers([0, 1, 2, 3, 4], 2, new AbortController().signal, review, stop);
  await drain();
  expect(started).toStrictEqual([0, 1]);
  expect(peak).toBe(2);

  for (const trial of [0, 1, 2, 3]) {
    pending(gates, trial).resolve();
    await drain();
    expect(peak).toBe(2);
  }
  expect(started).toStrictEqual([0, 1, 2, 3, 4]);

  pending(gates, 4).resolve();
  await expect(run).resolves.toBeUndefined();
  expect(inFlight).toBe(0);
});

test('reviews each trial once when concurrency exceeds the trials, and none for an empty list', async () => {
  const gates = new Map<number, ReviewGate>();
  const started: number[] = [];
  let stops = 0;
  const review = (trial: number) => {
    started.push(trial);
    const reviewGate = gate();
    gates.set(trial, reviewGate);
    return reviewGate.promise;
  };
  const stop = () => {
    stops += 1;
    return Promise.resolve();
  };

  const run = runSavedReviewers([0, 1, 2], 8, new AbortController().signal, review, stop);
  await drain();
  expect(started).toStrictEqual([0, 1, 2]);

  for (const trial of [0, 1, 2]) {
    pending(gates, trial).resolve();
  }
  await expect(run).resolves.toBeUndefined();
  expect(started).toStrictEqual([0, 1, 2]);
  expect(stops).toBe(0);

  const empty: number[] = [];
  const calls: number[] = [];
  const ignored = (trial: number) => {
    calls.push(trial);
    return Promise.resolve();
  };
  await expect(
    runSavedReviewers(empty, 4, new AbortController().signal, ignored, stop),
  ).resolves.toBeUndefined();
  expect(calls).toStrictEqual([]);
});

test('stops a failed review before its worker starts the next trial', async () => {
  const gates = new Map<number, ReviewGate>();
  const stops = new Map<number, ReviewGate>();
  const events: string[] = [];
  const review = (trial: number) => {
    events.push(`review:${String(trial)}`);
    const reviewGate = gate();
    gates.set(trial, reviewGate);
    return reviewGate.promise.catch((error: unknown) => {
      events.push(`failed:${String(trial)}`);
      throw error;
    });
  };
  const stop = (trial: number) => {
    events.push(`stop:${String(trial)}`);
    const stopGate = gate();
    stops.set(trial, stopGate);
    return stopGate.promise;
  };
  const first = new Error('review failed first');
  const second = new Error('review failed second');
  const third = new Error('review failed third');

  const run = runSavedReviewers([0, 1, 2], 1, new AbortController().signal, review, stop);
  const outcome = run.then(
    () => 'resolved' as const,
    (error: unknown) => error,
  );
  await drain();
  expect(events).toStrictEqual(['review:0']);

  pending(gates, 0).reject(first);
  await drain();
  expect(events).toStrictEqual(['review:0', 'failed:0', 'stop:0']);

  pending(stops, 0).resolve();
  await drain();
  expect(events).toStrictEqual(['review:0', 'failed:0', 'stop:0', 'review:1']);

  pending(gates, 1).reject(second);
  await drain();
  expect(events).toStrictEqual([
    'review:0',
    'failed:0',
    'stop:0',
    'review:1',
    'failed:1',
    'stop:1',
  ]);

  pending(stops, 1).resolve();
  await drain();
  expect(events).toStrictEqual([
    'review:0',
    'failed:0',
    'stop:0',
    'review:1',
    'failed:1',
    'stop:1',
    'review:2',
  ]);

  pending(gates, 2).reject(third);
  await drain();
  pending(stops, 2).resolve();
  await expect(outcome).resolves.toBe(first);
});

test('starts no new trial when stop fails and rethrows the first review error', async () => {
  const gates = new Map<number, ReviewGate>();
  const events: string[] = [];
  const reviewFailure = new Error('review failed');
  const stopFailure = new Error('stop failed');
  const review = (trial: number) => {
    events.push(`review:${String(trial)}`);
    const reviewGate = gate();
    gates.set(trial, reviewGate);
    return reviewGate.promise.catch((error: unknown) => {
      events.push(`failed:${String(trial)}`);
      throw error;
    });
  };
  const stop = (trial: number) => {
    events.push(`stop:${String(trial)}`);
    return Promise.reject(stopFailure);
  };

  const runSaved = runSavedReviewers([0, 1, 2], 2, new AbortController().signal, review, stop);
  const unsettled = Symbol('unsettled');
  let outcome: unknown = unsettled;
  const settled = runSaved.then(
    () => {
      outcome = 'resolved';
    },
    (error: unknown) => {
      outcome = error;
    },
  );
  await drain();
  expect(events).toStrictEqual(['review:0', 'review:1']);

  pending(gates, 0).reject(reviewFailure);
  await drain();
  expect(events).toStrictEqual(['review:0', 'review:1', 'failed:0', 'stop:0']);
  // The first error waits for the in-flight review to finish.
  expect(outcome).toBe(unsettled);

  pending(gates, 1).resolve();
  await settled;
  expect(outcome).toBe(reviewFailure);
  expect(events).toStrictEqual(['review:0', 'review:1', 'failed:0', 'stop:0']);
});

test('an abort stops new trials and wins over a review failure', async () => {
  const gates = new Map<number, ReviewGate>();
  const started: number[] = [];
  const controller = new AbortController();
  const abortReason = new Error('cancelled');
  const reviewFailure = new Error('review failed');
  const review = (trial: number) => {
    started.push(trial);
    const reviewGate = gate();
    gates.set(trial, reviewGate);
    return reviewGate.promise;
  };
  const stop = () => Promise.resolve();

  const run = runSavedReviewers([0, 1, 2, 3], 2, controller.signal, review, stop);
  let settled = false;
  const outcome = run
    .then(
      () => 'resolved' as const,
      (error: unknown) => error,
    )
    .finally(() => {
      settled = true;
    });
  await drain();
  expect(started).toStrictEqual([0, 1]);

  controller.abort(abortReason);
  pending(gates, 0).reject(reviewFailure);
  await drain();
  expect(started).toStrictEqual([0, 1]);
  // The abort also waits for the in-flight review to finish.
  expect(settled).toBe(false);

  pending(gates, 1).resolve();
  await expect(outcome).resolves.toBe(abortReason);
  expect(started).toStrictEqual([0, 1]);
});

test('reviews every trial exactly once when none fail', async () => {
  const reviewed = new Map<number, number>();
  let stops = 0;
  const review = (trial: number) => {
    reviewed.set(trial, (reviewed.get(trial) ?? 0) + 1);
    return Promise.resolve();
  };
  const stop = () => {
    stops += 1;
    return Promise.resolve();
  };

  await expect(
    runSavedReviewers([0, 1, 2, 3, 4], 3, new AbortController().signal, review, stop),
  ).resolves.toBeUndefined();
  expect([...reviewed.keys()]).toStrictEqual([0, 1, 2, 3, 4]);
  expect([...reviewed.values()]).toStrictEqual([1, 1, 1, 1, 1]);
  expect(stops).toBe(0);
});
