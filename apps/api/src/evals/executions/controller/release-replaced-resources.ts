import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import type {
  controllerExecutionActionSchema,
  ControllerScope,
  trialLaunchIntentSchema,
  trialPodIdentitySchema,
} from '@malm/eval-contracts';
import {
  computeNamespace,
  controllerLaunchFactSchema,
  controllerNoStartCleanupSchema,
  controllerRequestedFactSchema,
} from './config.schema.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { controllerKubernetesKubeconfig, controllerKubectl, kubernetesControl } from './control.ts';
import { ControllerOperationError, reportControllerError } from './diagnostics.ts';
import { controllerReleaseReplacedCause, liveObjectSchema } from './release-replaced.schema.ts';
import { controllerAttemptDirectory } from './runtime.ts';
import { ChildPodError } from './runtime/child-access.ts';
import { preparationJournal } from './runtime/child-pod-names.ts';
import { recoverPreparationPod } from './runtime/child-pod.ts';
import { discardChildPod } from './runtime/child-retire.ts';
import {
  childIntentSchema,
  childJournal,
  preparationPodUnitSchema,
} from './runtime/child.schema.ts';
import { computeName } from './runtime/compute-placement.ts';
import {
  computeAllocationSchema,
  computePlacementIntentSchema,
  type ComputeAllocation,
} from './runtime/compute.schema.ts';
import { preparationPodIntentSchema } from './runtime/preparation-pod.schema.ts';
import { optionalControllerFact, saveControllerFact } from './state.ts';

type Action = z.infer<typeof controllerExecutionActionSchema>;
type LaunchFact = z.infer<typeof controllerLaunchFactSchema>;
type PlacementIntent = z.infer<typeof computePlacementIntentSchema>;
export type HeldAttempt = {
  scope: ControllerScope;
  pod_identity: z.infer<typeof trialPodIdentitySchema> | null;
  launch_intent: z.infer<typeof trialLaunchIntentSchema> | null;
};

const sameHash = (left: object, right: object) =>
  canonicalJson(toJsonValue(left)).hash === canonicalJson(toJsonValue(right)).hash;

/** Leave what this controller cannot prove it owns, and say so in a private receipt. */
const keepResource = (
  config: ExecutionControllerConfig,
  scope: ControllerScope | Action['scope'],
  message: string,
) =>
  reportControllerError(
    config,
    new ControllerOperationError('CONTROLLER_RELEASE_REPLACED_RESOURCE_KEPT', message),
    scope,
    'controller_release_replaced_resource_kept',
  );

type Target = { kind: 'pod' | 'persistentvolumeclaim'; namespace: string; name: string };

/** Ownership is proven by the recorded UID plus every Malm label the original create set. */
const ownedOrAbsent = async (
  config: ExecutionControllerConfig,
  target: Target & { uid: string },
  labels: Record<string, string>,
) => {
  const { kind, namespace, name } = target;
  const observed = await controllerKubectl(config, [
    ...['-n', namespace, 'get', kind, name],
    ...['--ignore-not-found', '-o', 'json'],
  ]);
  if (!observed.stdout.trim()) {
    return true;
  }
  const live = liveObjectSchema.parse(parseJson(observed.stdout)).metadata;
  return (
    live.uid === target.uid &&
    Object.entries(labels).every(([key, value]) => live.labels?.[key] === value)
  );
};

const launchMatches = (held: HeldAttempt, fact: LaunchFact) =>
  sameHash(fact.scope, held.scope) &&
  sameHash(fact.intent, held.launch_intent ?? fact.intent) &&
  fact.operation.environment.namespace === fact.intent.namespace;

/** The attempt's launch record, only when it matches the attempt's SQL scope and intent. */
const launchRecord = async (config: ExecutionControllerConfig, held: HeldAttempt) => {
  const fact = await optionalControllerFact(
    join(controllerAttemptDirectory(config, held.scope), 'launch-intent.json'),
    controllerLaunchFactSchema,
  );
  const matched = fact && launchMatches(held, fact) ? fact : null;
  if (!matched && (fact || held.pod_identity || held.launch_intent)) {
    await keepResource(config, held.scope, 'A trial has no matching launch record; left in place.');
  }
  return matched;
};

const trialProven = async (
  config: ExecutionControllerConfig,
  identity: NonNullable<HeldAttempt['pod_identity']>,
  labels: Record<string, string>,
) => {
  const { namespace, name } = identity;
  return (
    (await ownedOrAbsent(config, { kind: 'pod', namespace, name, uid: identity.uid }, labels)) &&
    (await ownedOrAbsent(
      config,
      { kind: 'persistentvolumeclaim', namespace, name, uid: identity.disk_uid },
      labels,
    ))
  );
};

/** Delete one attempt's trial pod and disk by their recorded UIDs with this release's helper. */
export const removeTrialPod = async (config: ExecutionControllerConfig, held: HeldAttempt) => {
  const fact = await launchRecord(config, held);
  const identity = held.pod_identity;
  if (!fact) {
    return null;
  }
  if (!identity) {
    // Nothing was recorded, so only an absence proof by the launch labels is safe.
    await kubernetesControl(config, { ...fact.operation, operation: 'confirm-absent' }).catch(() =>
      keepResource(config, held.scope, 'An unrecorded trial pod may remain; left in place.'),
    );
    return null;
  }
  const labels = {
    'malm.io/intent': fact.operation.intent_id,
    'malm.io/controller': held.scope.controller_id,
  };
  if (
    identity.namespace !== fact.intent.namespace ||
    !(await trialProven(config, identity, labels))
  ) {
    await keepResource(
      config,
      held.scope,
      `Trial pod ${identity.name} is unproven; left in place.`,
    );
    return null;
  }
  controllerNoStartCleanupSchema.parse(
    await kubernetesControl(config, {
      ...fact.operation,
      operation: 'discard-unstarted',
      identity,
    }),
  );
  return identity.name;
};

/** Every member of the compute group is this attempt's own execution, and this attempt is one. */
const computeBelongs = (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
  { name, intent }: { name: string; intent: PlacementIntent },
) => {
  const members = intent.runtime_group ?? [intent.scope];
  return (
    name === computeName(config, intent.scope, intent.runtime_group) &&
    members.some((member) => sameHash(member, scope)) &&
    members.every(
      (member) => member.org_id === scope.org_id && member.execution_id === scope.execution_id,
    )
  );
};

const allocationMatches = (intent: PlacementIntent, allocation: ComputeAllocation) =>
  isDeepStrictEqual(
    [allocation.name, allocation.namespace, allocation.intent_id],
    [intent.name, intent.namespace, intent.intent_id],
  );

const computeProven = (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
  recorded: { name: string; intent: PlacementIntent; allocation: ComputeAllocation },
) =>
  computeBelongs(config, scope, recorded) &&
  allocationMatches(recorded.intent, recorded.allocation);

export type RecordedCompute = {
  root: string;
  allocation: ComputeAllocation;
  scope: ControllerScope;
};

/** The compute allocation an attempt ran in, only when it provably belongs to this execution. */
export const recordedCompute = async (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
): Promise<RecordedCompute | null> => {
  const requested = await optionalControllerFact(
    join(controllerAttemptDirectory(config, scope), 'runtime-requested.json'),
    controllerRequestedFactSchema,
  );
  const name = requested?.compute_name;
  if (!name) {
    return null;
  }
  const root = join(config.CONTROLLER_STATE_DIRECTORY, 'compute', name);
  const intent = await optionalControllerFact(
    join(root, 'placement-intent.json'),
    computePlacementIntentSchema,
  );
  const allocation = await optionalControllerFact(
    join(root, 'placement.json'),
    computeAllocationSchema,
  );
  if (intent && allocation && computeProven(config, scope, { name, intent, allocation })) {
    return { root, allocation, scope };
  }
  if (intent || allocation) {
    await keepResource(config, scope, `Compute pod ${name} is unproven; left in place.`);
  }
  return null;
};

/** Stop the compute pod and delete its disk by UID; its capture readers and grants go with it. */
export const removeCompute = async (
  config: ExecutionControllerConfig,
  { root, allocation, scope }: RecordedCompute,
) => {
  const { name, namespace, placement } = allocation;
  const labels = { 'malm.io/runtime-intent': allocation.intent_id };
  const pod = { kind: 'pod' as const, namespace, name, uid: placement.pod_uid };
  const disk = {
    kind: 'persistentvolumeclaim' as const,
    namespace,
    name,
    uid: placement.claim_uid,
  };
  if (!(await ownedOrAbsent(config, pod, labels)) || !(await ownedOrAbsent(config, disk, labels))) {
    await keepResource(config, scope, `Compute pod ${name} is unproven; left in place.`);
    return;
  }
  const request = {
    protocol: 'controller_compute_v1' as const,
    kubeconfig: controllerKubernetesKubeconfig(config),
    identity: {
      name,
      namespace,
      uid: placement.pod_uid,
      disk_uid: placement.claim_uid,
      volume_uid: placement.volume_uid,
      volume_name: placement.volume_name,
      node_name: placement.node_name,
      node_uid: placement.node_uid,
    },
  };
  await kubernetesControl(config, { ...request, operation: 'stop' });
  // The workspace release needs a durable authorization; this record is it.
  const authorization = { compute_name: name, scope, cause: controllerReleaseReplacedCause };
  await saveControllerFact(join(root, 'release-replaced.json'), authorization);
  await kubernetesControl(config, {
    ...request,
    operation: 'release',
    acknowledgement_sha256: canonicalJson(toJsonValue(authorization)).hash,
  });
};

const removeReportPod = async (config: ExecutionControllerConfig, action: Action, hash: string) => {
  const journal = childJournal(config, `malm-report-${hash}`);
  const intent = await optionalControllerFact(join(journal, 'intent.json'), childIntentSchema);
  if (!intent) {
    return;
  }
  const pod = { journal, namespace: computeNamespace(config), name: intent.name };
  await discardChildPod(config, pod).catch(async (error: unknown) => {
    if (!(error instanceof ChildPodError && error.code === 'CHILD_POD_RETAINED')) {
      throw error;
    }
    await keepResource(
      config,
      action.scope,
      `Report pod ${intent.name} is retained; left in place.`,
    );
  });
};

/** Preparation and report pods are recorded in their own journals and deleted by UID. */
export const removeActionPods = async (config: ExecutionControllerConfig, action: Action) => {
  const hash = canonicalJson(toJsonValue(action.scope)).hash.slice(0, 32);
  if (action.phase === 'report') {
    await removeReportPod(config, action, hash);
    return;
  }
  const unit = preparationPodUnitSchema.parse(`malm-preparation-${hash}`);
  // A preparation that never recorded its pod intent never created one.
  if (
    await optionalControllerFact(
      join(preparationJournal(config, unit), 'intent.json'),
      preparationPodIntentSchema,
    )
  ) {
    await recoverPreparationPod(config, unit);
  }
};
