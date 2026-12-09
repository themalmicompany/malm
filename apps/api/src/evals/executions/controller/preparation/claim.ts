import { setTimeout as delay } from 'node:timers/promises';
import { ApiError } from '@malm/contracts';
import { markControllerActionUncertain, renewControllerAction } from '../actions/ownership.ts';
import { failControllerPreparation } from '../actions/preparation.ts';
import { controllerTargetCredentials } from '../credentials.ts';
import { secretUnavailable } from '../../../../secrets/policy.ts';
import type { ActionWork, PreparationGrant, PreparationContext } from './context.ts';
import { reportPreparationFailure } from './refusals.ts';

/** A claimed grant resolves its connection credentials before it records an intent. */
export const claimCredentials = async (
  { config, pool, action, runtime, directory, signal }: PreparationGrant,
  work: ActionWork,
) => {
  if (work.controller_action.state !== 'claimed') {
    return null;
  }
  const scope = action.scope;
  return controllerTargetCredentials(runtime, {
    pool,
    scope,
    evaluation: work.config,
    directory,
    signal,
  })
    .then(({ policy, ...credentials }) => ({
      ...credentials,
      policy: policy.map(({ vault, ...binding }) => {
        if (vault === undefined) {
          throw secretUnavailable();
        }
        return { ...binding, vault };
      }),
    }))
    .catch(async (error: unknown) => {
      if (
        !signal.aborted &&
        error instanceof ApiError &&
        (error.code === 'CONNECTION_VERSION_UNAVAILABLE' || error.code === 'CONNECTION_CHANGED')
      ) {
        if (work.controller_action.request_sha256) {
          await markControllerActionUncertain(pool, scope);
        } else {
          const status = await failControllerPreparation(pool, scope);
          if (status === 'failed') {
            await reportPreparationFailure(config, scope, {
              code: error.code,
              reason: 'Preparation could not resolve its connection credentials.',
              error,
            });
          }
        }
      }
      throw error;
    });
};

export type CredentialPolicy = NonNullable<Awaited<ReturnType<typeof claimCredentials>>>['policy'];

/** Renews a claimed grant's lease; a refused renewal aborts the preparation. */
export const heartbeat = (
  context: PreparationContext,
  {
    work,
    policy,
    lifetime,
  }: { work: ActionWork; policy: CredentialPolicy | undefined; lifetime: AbortController },
) =>
  (async () => {
    while (!context.signal.aborted && work.controller_action.state === 'claimed') {
      await delay(15000, undefined, { signal: context.signal }).catch(() => {});
      context.signal.throwIfAborted();
      if (!(await renewControllerAction(context.pool, context.action.scope, policy))) {
        lifetime.abort();
      }
    }
  })().catch(() => {
    lifetime.abort();
  });
