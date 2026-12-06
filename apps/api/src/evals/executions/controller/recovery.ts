import { mkdir } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import type { Database } from '../../../database/connection.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerNoStartProofSchema,
  controllerInClusterHostSchema,
  controllerLaunchAbandonedCause,
  controllerComputeWorkspace,
  kubernetesObservationSchema,
  kubernetesStopProofSchema,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import {
  holdTrialFinalization,
  markTrialUncertain,
  recordTrialPod,
  releaseUnstartedTrial,
  withControllerAttempt,
} from './ownership.ts';
import { controllerAttemptDirectory } from './runtime.ts';
import {
  controllerLaunchFactSchema,
  controllerRequestedFactSchema,
  controllerPlacementRequestedSchema,
  controllerNoStartCleanupSchema,
} from './config.schema.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { kubernetesControl } from './control.ts';
import { ControllerOperationError, reportControllerError } from './diagnostics.ts';
import { readControllerLaunchFailure } from './launch-failure.ts';
import { optionalControllerFact, saveControllerFact } from './state.ts';
import { controllerRuntimeLocation } from './runtime/paths.ts';
import { readControllerMemberCompletion } from './runtime/completion.ts';
import { retainedControllerRuntime } from './release.ts';
import { computeName } from './runtime/compute-placement.ts';
import {
  computeAllocationSchema,
  computeNoStartReadySchema,
  computePlacementIntentSchema,
} from './runtime/compute.schema.ts';
import { releaseSettledComputeGroup, stopComputeRuntime } from './runtime/compute-lifecycle.ts';
import { revokeComputeTrialAccess } from './runtime/compute-access.ts';
import {
  controllerOutcomeSchema,
  controllerRuntimeExitSchema,
  runtimeExitConfirms,
} from './capture/capture.schema.ts';

/** Recover the recorded resource only; restarting a coordinator never starts task code. */
export const recoverControllerAttempt = async (
  config: ExecutionControllerConfig,
  pool: Database,
  scope: ControllerScope,
) => {
  const root = controllerAttemptDirectory(config, scope);
  const row = await withControllerAttempt(pool, scope, (_client, row) => Promise.resolve(row));
  const requested = await optionalControllerFact(
    join(root, 'runtime-requested.json'),
    controllerRequestedFactSchema,
  );
  const runtime = controllerRuntimeLocation(
    config.CONTROLLER_STATE_DIRECTORY,
    scope,
    requested?.runtime_group,
  );
  const unit = runtime.unit;
  if (
    requested &&
    (requested.unit !== unit ||
      requested.runtime_directory !== runtime.directory ||
      canonicalJson(toJsonValue(requested.scope)).hash !== canonicalJson(toJsonValue(scope)).hash)
  ) {
    throw new Error('Recovery runtime belongs to another original scope.');
  }
  const computeRoot = requested?.compute_name
    ? join(config.CONTROLLER_STATE_DIRECTORY, 'compute', requested.compute_name)
    : undefined;
  if (
    requested?.compute_name &&
    requested.compute_name !== computeName(config, scope, requested.runtime_group)
  ) {
    throw new Error('Recovery compute name differs from its original scope.');
  }
  const compute = computeRoot
    ? await optionalControllerFact(join(computeRoot, 'placement.json'), computeAllocationSchema)
    : null;
  if (compute) {
    const retained = await retainedControllerRuntime(config, root);
    await stopComputeRuntime(retained, compute);
  } else if (
    computeRoot &&
    (await optionalControllerFact(
      join(computeRoot, 'placement-intent.json'),
      computePlacementIntentSchema,
    ))
  ) {
    throw new Error('Compute placement is incomplete; retain its original pod and workspace.');
  }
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
  if (
    fact &&
    (canonicalJson(toJsonValue(fact.scope)).hash !== canonicalJson(toJsonValue(scope)).hash ||
      (row.launch_intent &&
        canonicalJson(toJsonValue(fact.intent)).hash !==
          canonicalJson(toJsonValue(row.launch_intent)).hash))
  ) {
    throw new Error('Recovery launch differs from its original SQL intent.');
  }
  if (fact && row.launch_intent) {
    await saveControllerFact(join(root, 'launch-intent.json'), fact);
  }
  const placement = await optionalControllerFact(
    join(root, 'placement-requested.json'),
    controllerPlacementRequestedSchema,
  );
  if (
    placement &&
    (!fact ||
      canonicalJson(toJsonValue(placement)).hash !==
        canonicalJson(toJsonValue({ scope, intent: fact.intent })).hash)
  ) {
    throw new Error('Placement journal differs from its original launch.');
  }
  const releaseNoStart = async (removed: boolean) => {
    if (compute) {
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
      const released = await releaseSettledComputeGroup(
        await retainedControllerRuntime(config, root),
        pool,
        compute,
        requested?.runtime_group ?? [scope],
      );
      if (!released) {
        return 'waiting-for-compute-group';
      }
    }
    // Every runtime runs in a pod, so no host process exists; the recorded unit
    // alone proves the host side absent.
    const stoppedHost = controllerInClusterHostSchema.parse({
      unit,
      runner: 'in_cluster',
      observed_at: new Date().toISOString(),
    });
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
  if (
    !row.task_may_have_started &&
    (!row.launch_intent || (requested?.placement_protocol && !placement))
  ) {
    return releaseNoStart(false);
  }
  if (!fact || !requested || !row.launch_intent) {
    await markTrialUncertain(pool, scope);
    return 'uncertain-original-intent';
  }
  const retained = await retainedControllerRuntime(config, root);
  if (fact.intent.artifact_sha256 !== retained.CONTROLLER_RUNTIME_SHA256) {
    throw new Error('Recovery requires the original sealed runtime release.');
  }
  const observed = kubernetesObservationSchema.parse(
    await kubernetesControl(config, {
      ...fact.operation,
      operation: 'observe',
      ...(row.pod_identity ? { identity: row.pod_identity } : {}),
    }),
  );
  let identity = row.pod_identity;
  if (observed.state !== 'absent') {
    identity = await recordTrialPod(pool, scope, observed.identity);
  }
  if (!row.task_may_have_started && identity) {
    controllerNoStartCleanupSchema.parse(
      await kubernetesControl(config, {
        ...fact.operation,
        operation: 'discard-unstarted',
        identity,
      }),
    );
    if (compute) {
      await revokeComputeTrialAccess(config, compute, identity.name);
    }
    return releaseNoStart(true);
  }
  if (!identity?.node_name || !identity.node_uid) {
    await markTrialUncertain(pool, scope);
    return 'uncertain-runtime';
  }
  const proof = kubernetesStopProofSchema.parse(
    await kubernetesControl(config, { ...fact.operation, operation: 'stop', identity }),
  );
  if (compute) {
    await revokeComputeTrialAccess(config, compute, identity.name);
  }
  const previous = await optionalControllerFact(
    join(root, 'outcome.json'),
    controllerOutcomeSchema,
  );
  const exited = await optionalControllerFact(
    join(root, 'runtime-exit.json'),
    controllerRuntimeExitSchema,
  );
  const completion =
    requested.runtime_group || compute
      ? await readControllerMemberCompletion(root, scope, fact.intent)
      : null;
  const confirmed =
    previous &&
    (previous.result.status === 'unknown' ||
      (previous.member_completion_sha256 === completion?.sha256 && Boolean(completion)) ||
      runtimeExitConfirms(exited, previous.result.status));
  const destination = previous ? 'recovered-outcome.json' : 'outcome.json';
  if (
    !confirmed &&
    !(await optionalControllerFact(join(root, destination), controllerOutcomeSchema))
  ) {
    await saveControllerFact(join(root, destination), {
      scope,
      result: completion?.result ?? { execution_id: scope.execution_id, status: 'unknown' },
      ...(completion ? { member_completion_sha256: completion.sha256 } : {}),
      proof,
      directory: join(compute ? controllerComputeWorkspace : runtime.directory, 'run'),
    });
  }
  await holdTrialFinalization(
    pool,
    scope,
    proof,
    confirmed ? previous.result.status === 'unknown' : !completion,
  );
  return 'retained-for-capture';
};
