/** Free a slot only after the failed reviewer has been confirmed stopped. */
export const runSavedReviewers = async <Trial>(
  trials: readonly Trial[],
  concurrency: number,
  signal: AbortSignal,
  review: (trial: Trial) => Promise<void>,
  stop: (trial: Trial) => Promise<void>,
) => {
  const pending = trials.values();
  const failures: unknown[] = [];
  let stopFailed = false;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, trials.length) }, async () => {
      while (!stopFailed && !signal.aborted) {
        const next = pending.next();
        if (next.done) {
          return;
        }
        const trial = next.value;
        try {
          await review(trial);
        } catch (error) {
          failures.push(error);
          try {
            await stop(trial);
          } catch (stopError) {
            stopFailed = true;
            failures.push(stopError);
          }
        }
      }
    }),
  );
  signal.throwIfAborted();
  if (failures.length) {
    throw failures[0];
  }
};
