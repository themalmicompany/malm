import { mkdir } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerNoStartProofSchema,
  controllerInClusterHostSchema,
  controllerLaunchAbandonedCause,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { releaseUnstartedTrial } from './ownership-release.ts';
import { ControllerOperationError, reportControllerError } from './diagnostics.ts';
import { readControllerLaunchFailure } from './launch-failure.ts';
import { optionalControllerFact, saveControllerFact } from './state.ts';
import { retainedControllerRuntime } from './release.ts';
import { computeNoStartReadySchema } from './runtime/compute.schema.ts';
import { releaseSettledComputeGroup } from './runtime/compute-lifecycle.ts';
import { controllerRuntimeExitSchema } from './capture/capture.schema.ts';
import type { RecoveryFacts } from './recovery-facts.ts';

/** Marks this member settled; its compute group is released once every member has settled. */
const releaseComputeMember = async (
  facts: RecoveryFacts,
  compute: NonNullable<RecoveryFacts['compute']>,
  removed: boolean,
) => {
  const { config, pool, scope, root, requested } = facts;
  // Stop proof is independent of whether the cancelled exec stream returned an exit record.
  const exit = await optionalControllerFact(
    join(root, 'runtime-exit.json'),
    controllerRuntimeExitSchema,
  );
  if (exit && !isDeepStrictEqual(exit.scope, scope)) {
    throw new Error('Retained compute exit record belongs to another attempt.');
  }
  const ready = computeNoStartReadySchema.parse({
    scope,
    compute_name: compute.name,
    placement: removed ? 'removed' : 'not_requested',
  });
  await saveControllerFact(join(root, 'compute-no-start-ready.json'), ready);
  return releaseSettledComputeGroup(await retainedControllerRuntime(config, root), pool, {
    allocation: compute,
    scopes: requested?.runtime_group ?? [scope],
  });
};

const readPreviousNoStart = async (root: string, scope: ControllerScope) => {
  await mkdir(root, { recursive: true, mode: 0o750 });
  const previous = await optionalControllerFact(
    join(root, 'no-start.json'),
    controllerNoStartProofSchema,
  );
  if (
    previous &&
    canonicalJson(toJsonValue(previous.scope)).hash !== canonicalJson(toJsonValue(scope)).hash
  ) {
    throw new Error('Retained no-start proof belongs to another scope.');
  }
  return previous;
};

/** Records the no-start proof with its cause and releases the trial as never started. */
const recordNoStart = async (facts: RecoveryFacts, removed: boolean) => {
  const { config, pool, scope, root, requested, runtime } = facts;
  // Every runtime runs in a pod, so no host process exists; the recorded unit
  // alone proves the host side absent.
  const stoppedHost = controllerInClusterHostSchema.parse({
    unit: runtime.unit,
    runner: 'in_cluster',
    observed_at: new Date().toISOString(),
  });
  const previous = await readPreviousNoStart(root, scope);
  // The cause survives the process that observed it; an unrecorded release
  // (a lost controller) still names its own cause so the CLI can show it.
  const launchFailure = await readControllerLaunchFailure(config, scope);
  const cause = launchFailure?.cause ?? controllerLaunchAbandonedCause;
  const proof = controllerNoStartProofSchema.parse({
    protocol: 'controller_no_start_v1',
    scope,
    ...(requested?.runtime_group ? { runtime_group: requested.runtime_group } : {}),
    workspace_absent: true,
    placement: removed ? 'removed' : 'not_requested',
    host: stoppedHost,
    cause,
    observed_at: new Date().toISOString(),
  });
  if (!previous) {
    await saveControllerFact(join(root, 'no-start.json'), proof);
  }
  if (!launchFailure) {
    await reportControllerError(
      config,
      new ControllerOperationError(cause.code, cause.message),
      scope,
      'controller_launch_abandoned',
    ).catch(() => {});
  }
  await releaseUnstartedTrial(pool, scope, proof);
  return 'released-unstarted';
};

/** Releases an attempt whose task never started, after its compute group settles. */
export const releaseNoStart = async (facts: RecoveryFacts, removed: boolean) => {
  if (facts.compute && !(await releaseComputeMember(facts, facts.compute, removed))) {
    return 'waiting-for-compute-group';
  }
  return recordNoStart(facts, removed);
};
