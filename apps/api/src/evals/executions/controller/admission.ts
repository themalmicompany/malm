import type { ControllerScope } from '@malm/eval-contracts';
import type { watchTrialPlacements } from './control.ts';
import { ControllerLaunchSkippedError } from './diagnostics.ts';
import { startControllerJob } from './jobs.ts';
import { recordControllerLaunchFailure } from './launch-failure.ts';
import type { ControllerLoop } from './loop-state.ts';
import { claimTrialWithinBudget } from './execution-budget.ts';
import { runControllerTrials } from './runtime.ts';
import {
  controllerBlockingLimit,
  controllerHasHeadroom,
  recordCapacityWait,
} from './runtime/capacity.ts';
import { measureControllerPhase } from './telemetry.ts';
import { pendingControllerAttempts } from './work.ts';

type PlacementWatch = ReturnType<typeof watchTrialPlacements>;
type ClaimedTrial = { scope: ControllerScope; claimedAt: number };

/** Record the capacity wait on the execution; true while the host lacks headroom. */
const admissionBlocked = async (
  loop: ControllerLoop,
  pending: { org_id: string; execution_id: string },
) => {
  const { config, pool, scopes, parentActions } = loop;
  const blockingLimit = await controllerBlockingLimit(config, pool, {
    scopes: scopes.values(),
    admission: true,
    actions: parentActions.values(),
  });
  if (blockingLimit !== null) {
    if (loop.capacityWaitOn && loop.capacityWaitOn.execution_id !== pending.execution_id) {
      await recordCapacityWait(pool, loop.capacityWaitOn, null);
    }
    loop.capacityWaitOn = pending;
    await recordCapacityWait(pool, pending, blockingLimit);
    if (!loop.waitingForHeadroom) {
      console.log(
        JSON.stringify({
          event: 'controller_admission_waiting',
          reason: 'host_headroom',
        }),
      );
    }
    loop.waitingForHeadroom = true;
    return true;
  }
  if (loop.waitingForHeadroom) {
    console.log(JSON.stringify({ event: 'controller_admission_resumed' }));
    loop.waitingForHeadroom = false;
  }
  if (loop.capacityWaitOn) {
    await recordCapacityWait(pool, loop.capacityWaitOn, null);
    loop.capacityWaitOn = undefined;
  }
  return false;
};

/** Claim up to `extra` more attempts of the same execution to share the runtime. */
const claimRuntimeCompanions = async (
  loop: ControllerLoop,
  scope: ControllerScope,
  extra: number,
) => {
  const { config, pool, scopes, parentActions } = loop;
  const companions: ClaimedTrial[] = [];
  for (const next of await pendingControllerAttempts(pool, config.CONTROLLER_ID, {
    executionId: scope.execution_id,
    perExecution: extra,
  })) {
    if (
      !config.CONTROLLER_COMPUTE_IMAGE &&
      !(await controllerHasHeadroom(config, pool, {
        scopes: scopes.values(),
        admission: false,
        actions: parentActions.values(),
      }))
    ) {
      break;
    }
    const claimedAt = performance.now();
    const member = await claimTrialWithinBudget(pool, next);
    if (member) {
      companions.push({ scope: member, claimedAt });
    }
  }
  return companions;
};

const startTrialRuntime = (
  loop: ControllerLoop,
  {
    scope,
    members,
    placementWatch,
  }: { scope: ControllerScope; members: ClaimedTrial[]; placementWatch: PlacementWatch },
) => {
  const { config, pool, store, shutdown, active, runtimeManifest } = loop;
  startControllerJob(loop, {
    jobs: active,
    members: [scope, ...members.slice(1).map((member) => member.scope)],
    work: async () => {
      const launchSecretValues: string[] = [];
      try {
        await measureControllerPhase(
          'runtime',
          () =>
            runControllerTrials({
              config,
              pool,
              store,
              claims: members,
              shutdown: shutdown.signal,
              waitForPlacement: placementWatch.wait,
              stdio: runtimeManifest.controller_stdio === true,
              launchSecretValues,
            }),
          scope,
        );
      } catch (error) {
        if (!shutdown.signal.aborted) {
          await recordControllerLaunchFailure(
            config,
            error instanceof ControllerLaunchSkippedError
              ? error.scopes
              : members.map((member) => member.scope),
            error,
            launchSecretValues,
          );
        }
        throw error;
      }
    },
    backoffAfterSuccess: false,
  });
};

/** One pass over pending attempts; returns whether any attempt was admitted. */
const admitTrialRound = async (
  loop: ControllerLoop,
  admission: { admitted: number },
  placementWatch: PlacementWatch,
) => {
  const { config, pool, shutdown } = loop;
  let progress = false;
  for (const pending of await pendingControllerAttempts(pool, config.CONTROLLER_ID)) {
    shutdown.signal.throwIfAborted();
    if (await admissionBlocked(loop, pending)) {
      break;
    }
    const claimedAt = performance.now();
    const scope = await claimTrialWithinBudget(pool, pending);
    if (!scope) {
      continue;
    }
    progress = true;
    admission.admitted++;
    const members = [{ scope, claimedAt }];
    const extra = Math.min(config.CONTROLLER_TRIALS_PER_RUNTIME - 1, 32 - admission.admitted);
    if (extra > 0) {
      const companions = await claimRuntimeCompanions(loop, scope, extra);
      members.push(...companions);
      admission.admitted += companions.length;
    }
    startTrialRuntime(loop, { scope, members, placementWatch });
    if (admission.admitted >= 32) {
      break;
    }
  }
  return progress;
};

/** Admit up to 32 new trial attempts per pass while admission is enabled. */
export const admitTrialAttempts = async (
  loop: ControllerLoop,
  admitting: boolean,
  placementWatch: PlacementWatch,
) => {
  const admission = { admitted: 0 };
  for (let round = 0; admitting && round < 32 && admission.admitted < 32; round++) {
    if (!(await admitTrialRound(loop, admission, placementWatch))) {
      break;
    }
  }
};
