import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ControllerScope } from '@malm/eval-contracts';
import { errorCode } from '@malm/os-compat';
import { boundCaptureFailures, boundRecoveryFailures } from './capture/failure.ts';
import { captureControllerAttempt } from './capture/main.ts';
import { releaseControllerCapture, resumeControllerRelease } from './capture/release.ts';
import { startControllerJob } from './jobs.ts';
import type { ControllerLoop } from './loop-state.ts';
import { withControllerAttempt } from './ownership.ts';
import { recoverControllerAttempt } from './recovery.ts';
import { retainedControllerRuntime } from './release.ts';
import { controllerAttemptDirectory } from './runtime.ts';
import { controllerHasHeadroom } from './runtime/capacity.ts';
import { measureControllerPhase, observeControllerPhase } from './telemetry.ts';
import { pendingControllerRecoveries } from './work.ts';

const finalizeControllerAttempt = async (loop: ControllerLoop, scope: ControllerScope) => {
  const { config, pool, store, shutdown, scopes, parentActions } = loop;
  if (await resumeControllerRelease(config, { pool, store, scope }, shutdown.signal)) {
    return;
  }
  const started = await withControllerAttempt(pool, scope, (_client, row) =>
    Promise.resolve(row.task_may_have_started),
  );
  if (!started) {
    await boundRecoveryFailures(loop, scope, () => recoverControllerAttempt(config, pool, scope));
    return;
  }
  const directory = controllerAttemptDirectory(config, scope);
  const others = [...scopes.entries()]
    .filter(([key]) => key !== directory)
    .map(([, value]) => value);
  if (
    !(await controllerHasHeadroom(config, pool, {
      scopes: others,
      admission: false,
      actions: parentActions.values(),
    }))
  ) {
    return;
  }
  const retained = await retainedControllerRuntime(
    config,
    controllerAttemptDirectory(config, scope),
  );
  const outcomeAt = await stat(join(directory, 'outcome.json'))
    .then((value) => value.mtimeMs)
    .catch(() => null);
  if (outcomeAt !== null) {
    observeControllerPhase('capture_queue', Math.max(0, Date.now() - outcomeAt) / 1000, scope);
  }
  const captured = await boundCaptureFailures(loop, scope, () =>
    captureControllerAttempt(retained, { pool, store, scope }, shutdown.signal),
  );
  if (!captured) {
    return;
  }
  await measureControllerPhase(
    'release',
    () => releaseControllerCapture(retained, { pool, store, scope }, shutdown.signal),
    scope,
  );
};

/** Start one finalization or release recovery per pass, paging through recoverable attempts. */
export const resumePendingRecoveries = async (loop: ControllerLoop) => {
  const { config, pool, store, shutdown, control, scopes, retryAfter } = loop;
  const recoveries = await pendingControllerRecoveries(
    pool,
    config.CONTROLLER_ID,
    loop.recoveryAfter,
  );
  let next = recoveries.length === 32 ? recoveries.at(-1) : undefined;
  for (const scope of recoveries) {
    const directory = controllerAttemptDirectory(config, scope);
    if (scopes.has(directory) || retryAfter.has(directory)) {
      continue;
    }
    const entries = await readdir(directory).catch((error): string[] => {
      if (errorCode(error) === 'ENOENT') {
        return [];
      }
      throw error;
    });
    if (entries.includes('outcome.json')) {
      startControllerJob(loop, {
        jobs: control,
        members: [scope],
        work: async () => {
          await finalizeControllerAttempt(loop, scope);
        },
      });
      next = scope;
      break;
    }
    startControllerJob(loop, {
      jobs: control,
      members: [scope],
      work: async () => {
        const released = await resumeControllerRelease(
          config,
          { pool, store, scope },
          shutdown.signal,
        );
        const recover = () => recoverControllerAttempt(config, pool, scope);
        // A started task ends only through capture, after its pod is proven stopped.
        const outcome = released
          ? 'release-acknowledged'
          : (await withControllerAttempt(pool, scope, (_client, row) =>
                Promise.resolve(row.task_may_have_started),
              ))
            ? await recover()
            : await boundRecoveryFailures(loop, scope, recover);
        console.log(
          JSON.stringify({
            event: 'controller_capture_pending',
            outcome,
            execution_id: scope.execution_id,
            trial_id: scope.trial_id,
          }),
        );
      },
    });
    next = scope;
    break;
  }
  loop.recoveryAfter = next;
};
