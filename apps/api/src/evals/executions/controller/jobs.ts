import type { ControllerScope } from '@malm/eval-contracts';
import type { ControllerLoop } from './loop-state.ts';
import { controllerAttemptDirectory } from './runtime.ts';
import { controllerRuntimeLocation } from './runtime/paths.ts';

/** Track one attempt job and back its members off after a failure (or any finish by default). */
export const startControllerJob = (
  loop: ControllerLoop,
  {
    jobs,
    members,
    work,
    backoffAfterSuccess = true,
  }: {
    jobs: Map<string, Promise<void>>;
    members: [ControllerScope, ...ControllerScope[]];
    work: () => Promise<void>;
    backoffAfterSuccess?: boolean;
  },
) => {
  const { config, active, scopes, retryAfter, report } = loop;
  const [scope] = members;
  const key = controllerAttemptDirectory(config, scope);
  const runtimeUnit =
    jobs !== active
      ? undefined
      : config.CONTROLLER_COMPUTE_IMAGE
        ? null
        : controllerRuntimeLocation(
            config.CONTROLLER_STATE_DIRECTORY,
            scope,
            members.length > 1 ? members : undefined,
          ).unit;
  for (const member of members) {
    scopes.set(controllerAttemptDirectory(config, member), { scope: member, runtimeUnit });
  }
  if (jobs === active) {
    loop.activeTrials += members.length;
  }
  let retry = backoffAfterSuccess;
  const promise = Promise.resolve()
    .then(work)
    .catch(async (error: unknown) => {
      retry = true;
      await report(error, scope);
    })
    .finally(() => {
      jobs.delete(key);
      if (jobs === active) {
        loop.activeTrials -= members.length;
      }
      for (const member of members) {
        const memberKey = controllerAttemptDirectory(config, member);
        scopes.delete(memberKey);
        if (retry) {
          retryAfter.set(memberKey, Date.now() + 10000);
        }
      }
    });
  jobs.set(key, promise);
};
