import { join } from 'node:path';
import type { z } from 'zod';
import type { Database } from '../../../database/connection.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { withControllerAttempt } from './ownership.ts';
import { ControllerOperationError } from './diagnostics.ts';
import { controllerAttemptDirectory } from './runtime.ts';
import {
  controllerLaunchFactSchema,
  controllerRequestedFactSchema,
  controllerPlacementRequestedSchema,
} from './config.schema.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { optionalControllerFact, saveControllerFact } from './state.ts';
import { controllerRuntimeLocation } from './runtime/paths.ts';
import { retainedControllerRuntime } from './release.ts';
import { computeName, observeComputePlacement } from './runtime/compute-placement.ts';
import {
  computeAllocationSchema,
  computeCreatedResourceSchema,
  computePlacementIntentSchema,
} from './runtime/compute.schema.ts';
import { stopComputeRuntime } from './runtime/compute-lifecycle.ts';

const sameHash = (left: object, right: object) =>
  canonicalJson(toJsonValue(left)).hash === canonicalJson(toJsonValue(right)).hash;

const readAttemptRow = (pool: Database, scope: ControllerScope) =>
  withControllerAttempt(pool, scope, (_client, row) => Promise.resolve(row));

type AttemptRow = Awaited<ReturnType<typeof readAttemptRow>>;

/** The recorded runtime request, which must belong to this exact scope. */
const readRecoveryRuntime = async (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
  root: string,
) => {
  const requested = await optionalControllerFact(
    join(root, 'runtime-requested.json'),
    controllerRequestedFactSchema,
  );
  const runtime = controllerRuntimeLocation(
    config.CONTROLLER_STATE_DIRECTORY,
    scope,
    requested?.runtime_group,
  );
  if (
    requested &&
    (requested.unit !== runtime.unit ||
      requested.runtime_directory !== runtime.directory ||
      !sameHash(requested.scope, scope))
  ) {
    throw new Error('Recovery runtime belongs to another original scope.');
  }
  return { requested, runtime };
};

type RequestedFact = Awaited<ReturnType<typeof readRecoveryRuntime>>['requested'];

const recordedComputeRoot = (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
  requested: RequestedFact,
) => {
  const computeRoot = requested?.compute_name
    ? join(config.CONTROLLER_STATE_DIRECTORY, 'compute', requested.compute_name)
    : undefined;
  if (
    requested?.compute_name &&
    requested.compute_name !== computeName(config, scope, requested.runtime_group)
  ) {
    throw new Error('Recovery compute name differs from its original scope.');
  }
  return computeRoot;
};

const incompletePlacement = (cause?: unknown) =>
  new ControllerOperationError(
    'COMPUTE_PLACEMENT_INCOMPLETE',
    'Compute placement is incomplete and its pod is not placed; retain its original pod and workspace.',
    { cause },
  );

/**
 * Adopts a compute pod placed after its launch stopped waiting. No task ran in it: an exec
 * requires the placement record this writes.
 */
const adoptComputePlacement = async (config: ExecutionControllerConfig, computeRoot: string) => {
  const [intent, pod, claim] = await Promise.all([
    optionalControllerFact(
      join(computeRoot, 'placement-intent.json'),
      computePlacementIntentSchema,
    ),
    optionalControllerFact(join(computeRoot, 'pod-created.json'), computeCreatedResourceSchema),
    optionalControllerFact(join(computeRoot, 'pvc-created.json'), computeCreatedResourceSchema),
  ]);
  if (!intent) {
    return null;
  }
  const allocation =
    pod && claim
      ? await observeComputePlacement(config, {
          ...intent,
          podUid: pod.uid,
          claimUid: claim.uid,
        }).catch((error: unknown) => {
          throw incompletePlacement(error);
        })
      : null;
  if (!allocation) {
    throw incompletePlacement();
  }
  await saveControllerFact(join(computeRoot, 'placement.json'), allocation);
  return allocation;
};

/** Stops a placed compute runtime, adopting one placed after its launch stopped waiting. */
const recoverComputePlacement = async (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
  { root, requested }: { root: string; requested: RequestedFact },
) => {
  const computeRoot = recordedComputeRoot(config, scope, requested);
  if (!computeRoot) {
    return null;
  }
  const retained = await retainedControllerRuntime(config, root);
  const compute =
    (await optionalControllerFact(join(computeRoot, 'placement.json'), computeAllocationSchema)) ??
    (await adoptComputePlacement(retained, computeRoot));
  if (compute) {
    await stopComputeRuntime(retained, compute);
  }
  return compute;
};

const verifyLaunchFact = (
  scope: ControllerScope,
  row: AttemptRow,
  fact: z.infer<typeof controllerLaunchFactSchema> | null,
) => {
  if (
    fact &&
    (!sameHash(fact.scope, scope) ||
      (row.launch_intent && !sameHash(fact.intent, row.launch_intent)))
  ) {
    throw new Error('Recovery launch differs from its original SQL intent.');
  }
};

/** The launch intent, taken from its pending copy and kept once SQL recorded the intent. */
const readLaunchFact = async (scope: ControllerScope, root: string, row: AttemptRow) => {
  let fact = await optionalControllerFact(
    join(root, 'launch-intent.json'),
    controllerLaunchFactSchema,
  );
  if (!fact && row.launch_intent) {
    fact = await optionalControllerFact(
      join(root, 'launch-intent.json.pending'),
      controllerLaunchFactSchema,
    );
  }
  verifyLaunchFact(scope, row, fact);
  if (fact && row.launch_intent) {
    await saveControllerFact(join(root, 'launch-intent.json'), fact);
  }
  return fact;
};

const readPlacementJournal = async (
  scope: ControllerScope,
  root: string,
  fact: Awaited<ReturnType<typeof readLaunchFact>>,
) => {
  const placement = await optionalControllerFact(
    join(root, 'placement-requested.json'),
    controllerPlacementRequestedSchema,
  );
  if (placement && (!fact || !sameHash(placement, { scope, intent: fact.intent }))) {
    throw new Error('Placement journal differs from its original launch.');
  }
  return placement;
};

/** Reads and checks every recorded fact of an attempt; stops its placed compute runtime. */
export const readRecoveryFacts = async (
  config: ExecutionControllerConfig,
  pool: Database,
  scope: ControllerScope,
) => {
  const root = controllerAttemptDirectory(config, scope);
  const row = await readAttemptRow(pool, scope);
  const { requested, runtime } = await readRecoveryRuntime(config, scope, root);
  const compute = await recoverComputePlacement(config, scope, { root, requested });
  const fact = await readLaunchFact(scope, root, row);
  const placement = await readPlacementJournal(scope, root, fact);
  return { config, pool, scope, root, row, requested, runtime, compute, fact, placement };
};

export type RecoveryFacts = Awaited<ReturnType<typeof readRecoveryFacts>>;
