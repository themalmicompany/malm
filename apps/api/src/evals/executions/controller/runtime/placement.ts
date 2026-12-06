import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Database } from '../../../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerPlacementSchema,
  kubernetesObservationSchema,
  kubernetesPodPlanSchema,
  trialLaunchIntentSchema,
} from '@malm/eval-contracts';
import type { ControllerScope, KubernetesControlRequest } from '@malm/eval-contracts';
import { grantTrialStart, pinTrialLaunch, recordTrialPod } from '../ownership.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubernetesKubeconfig, kubernetesControl } from '../control.ts';
import { observeBeforeLaunch, type ControllerObservationWork } from '../observation-lifecycle.ts';
import { saveControllerFact } from '../state.ts';
import { grantComputeTrialAccess } from './compute-access.ts';
import type { ComputeAllocation } from './compute.schema.ts';

/** Create the original pod once and grant only after its exact placement is protected. */
export const placeControllerTrial = async ({
  config,
  pool,
  scope,
  root,
  contextId,
  environment,
  signal,
  assertLease = () => {
    signal.throwIfAborted();
  },
  waitForPlacement,
  compute,
  work,
}: {
  config: ExecutionControllerConfig;
  pool: Database;
  scope: ControllerScope;
  root: string;
  contextId: string;
  environment: KubernetesControlRequest['environment'];
  signal: AbortSignal;
  assertLease?: () => void;
  waitForPlacement: (pod: string, signal: AbortSignal) => Promise<void>;
  compute?: ComputeAllocation;
  work?: ControllerObservationWork;
}) => {
  const intentId = randomUUID();
  const operation: KubernetesControlRequest = {
    protocol: 'controller_kubernetes_v1',
    operation: 'plan',
    directory: join(root, 'control', intentId),
    context_id: contextId,
    scope,
    intent_id: intentId,
    environment: {
      ...environment,
      candidate_env: undefined,
      kubeconfig: controllerKubernetesKubeconfig(config),
    },
  };
  const plan = kubernetesPodPlanSchema.parse(await kubernetesControl(config, operation));
  const intent = trialLaunchIntentSchema.parse({
    protocol: 'kubernetes_attempt_v1',
    intent_id: intentId,
    pod_name: 'trial-' + contextId.replaceAll('-', ''),
    namespace: environment.namespace,
    image: environment.image,
    artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    pod_spec_sha256: canonicalJson(toJsonValue(plan)).hash,
    created_at: new Date().toISOString(),
  });
  await saveControllerFact(join(root, 'launch-intent.json'), {
    scope,
    intent,
    operation,
  });
  await pinTrialLaunch(pool, scope, intent);
  // A declaring scenario is read, fail-closed, after ownership is pinned and
  // strictly before the first external create request or the start grant.
  await observeBeforeLaunch(config, pool, scope, root, signal, work);
  signal.throwIfAborted();
  await saveControllerFact(join(root, 'placement-requested.json'), {
    scope,
    intent,
  });
  signal.throwIfAborted();
  // An uncertain create is observed under the original intent, never repeated.
  let observed;
  try {
    observed = kubernetesObservationSchema.parse(
      await kubernetesControl(config, { ...operation, operation: 'place' }),
    );
  } catch (error) {
    // A failed plan-Secret check is terminal: the trial must not observe and
    // retry as if the create were merely uncertain.
    if (error instanceof ApiError && error.code.startsWith('TRIAL_PLAN_SECRET_')) {
      throw error;
    }
    observed = kubernetesObservationSchema.parse(
      await kubernetesControl(config, { ...operation, operation: 'observe' }),
    );
  }
  let recorded;
  for (;;) {
    signal.throwIfAborted();
    if (observed.state === 'absent') {
      throw new Error('Launch remains uncertain; the original pod is not observable.');
    }
    if (!isDeepStrictEqual(recorded, observed.identity)) {
      recorded = await recordTrialPod(pool, scope, observed.identity);
    }
    signal.throwIfAborted();
    if (observed.state === 'ready') {
      const placement = controllerPlacementSchema.parse({
        scope,
        intent,
        identity: observed.identity,
      });
      assertLease();
      await grantTrialStart(pool, scope, placement.identity, assertLease);
      if (compute && !signal.aborted) {
        await grantComputeTrialAccess(config, compute, placement, signal);
      }
      return { operation, placement };
    }
    signal.throwIfAborted();
    await waitForPlacement(intent.pod_name, signal);
    observed = kubernetesObservationSchema.parse(
      await kubernetesControl(config, {
        ...operation,
        operation: 'observe',
        identity: observed.identity,
      }),
    );
  }
};
