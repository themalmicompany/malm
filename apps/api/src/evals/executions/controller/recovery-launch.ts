import { join } from 'node:path';
import {
  controllerComputeWorkspace,
  kubernetesObservationSchema,
  kubernetesStopProofSchema,
} from '@malm/eval-contracts';
import { holdTrialFinalization, markTrialUncertain, recordTrialPod } from './ownership.ts';
import { controllerNoStartCleanupSchema } from './config.schema.ts';
import { kubernetesControl } from './control.ts';
import { optionalControllerFact, saveControllerFact } from './state.ts';
import { readControllerMemberCompletion } from './runtime/completion.ts';
import { retainedControllerRuntime } from './release.ts';
import { revokeComputeTrialAccess } from './runtime/compute-access.ts';
import {
  controllerOutcomeSchema,
  controllerRuntimeExitSchema,
  runtimeExitConfirms,
} from './capture/capture.schema.ts';
import type { RecoveryFacts } from './recovery-facts.ts';
import { releaseNoStart } from './recovery-no-start.ts';

type LaunchFact = NonNullable<RecoveryFacts['fact']>;

const observeTrialPod = async (facts: RecoveryFacts, fact: LaunchFact) => {
  const { config, pool, scope, row } = facts;
  const observed = kubernetesObservationSchema.parse(
    await kubernetesControl(config, {
      ...fact.operation,
      operation: 'observe',
      ...(row.pod_identity ? { identity: row.pod_identity } : {}),
    }),
  );
  return observed.state !== 'absent'
    ? recordTrialPod(pool, scope, observed.identity)
    : row.pod_identity;
};

type PodIdentity = NonNullable<Awaited<ReturnType<typeof observeTrialPod>>>;

const discardUnstartedPod = async (
  facts: RecoveryFacts,
  fact: LaunchFact,
  identity: PodIdentity,
) => {
  const { config, compute } = facts;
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
  return releaseNoStart(facts, true);
};

const stopTrialRuntime = async (facts: RecoveryFacts, fact: LaunchFact, identity: PodIdentity) => {
  const { config, compute } = facts;
  const proof = kubernetesStopProofSchema.parse(
    await kubernetesControl(config, { ...fact.operation, operation: 'stop', identity }),
  );
  if (compute) {
    await revokeComputeTrialAccess(config, compute, identity.name);
  }
  return proof;
};

const readCaptureEvidence = async (
  facts: RecoveryFacts,
  fact: LaunchFact,
  requested: NonNullable<RecoveryFacts['requested']>,
) => {
  const { root, scope, compute } = facts;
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
  return { previous, exited, completion };
};

type CaptureEvidence = Awaited<ReturnType<typeof readCaptureEvidence>>;
type StopProof = Awaited<ReturnType<typeof stopTrialRuntime>>;

/** An earlier outcome stands when it is unknown or its completion or exit record confirms it. */
const outcomeConfirmed = ({ previous, exited, completion }: CaptureEvidence) =>
  previous &&
  (previous.result.status === 'unknown' ||
    (previous.member_completion_sha256 === completion?.sha256 && Boolean(completion)) ||
    runtimeExitConfirms(exited, previous.result.status));

const writeRecoveredOutcome = async (
  facts: RecoveryFacts,
  { previous, completion }: CaptureEvidence,
  proof: StopProof,
) => {
  const { scope, root, compute, runtime } = facts;
  const destination = join(root, previous ? 'recovered-outcome.json' : 'outcome.json');
  if (await optionalControllerFact(destination, controllerOutcomeSchema)) {
    return;
  }
  await saveControllerFact(destination, {
    scope,
    result: completion?.result ?? { execution_id: scope.execution_id, status: 'unknown' },
    ...(completion ? { member_completion_sha256: completion.sha256 } : {}),
    proof,
    directory: join(compute ? controllerComputeWorkspace : runtime.directory, 'run'),
  });
};

/** Writes the outcome unless an earlier one stands, then holds the trial for capture. */
const settleRecoveredOutcome = async (
  facts: RecoveryFacts,
  evidence: CaptureEvidence,
  proof: StopProof,
) => {
  const confirmed = outcomeConfirmed(evidence);
  if (!confirmed) {
    await writeRecoveredOutcome(facts, evidence, proof);
  }
  const { previous, completion } = evidence;
  await holdTrialFinalization(
    facts.pool,
    facts.scope,
    proof,
    previous && confirmed ? previous.result.status === 'unknown' : !completion,
  );
};

/** Stops a started attempt's pod and keeps its outcome for capture. */
export const resumeRecordedLaunch = async (
  facts: RecoveryFacts,
  fact: LaunchFact,
  requested: NonNullable<RecoveryFacts['requested']>,
) => {
  const { config, pool, scope, root, row } = facts;
  const retained = await retainedControllerRuntime(config, root);
  if (fact.intent.artifact_sha256 !== retained.CONTROLLER_RUNTIME_SHA256) {
    throw new Error('Recovery requires the original sealed runtime release.');
  }
  const identity = await observeTrialPod(facts, fact);
  if (!row.task_may_have_started && identity) {
    return discardUnstartedPod(facts, fact, identity);
  }
  if (!identity?.node_name || !identity.node_uid) {
    await markTrialUncertain(pool, scope);
    return 'uncertain-runtime';
  }
  const proof = await stopTrialRuntime(facts, fact, identity);
  const evidence = await readCaptureEvidence(facts, fact, requested);
  await settleRecoveredOutcome(facts, evidence, proof);
  return 'retained-for-capture';
};
