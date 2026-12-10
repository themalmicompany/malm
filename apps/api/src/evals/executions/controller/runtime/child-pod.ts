import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import {
  controllerPreparationPodAbsentHostSchema,
  controllerPreparationPodHostSchema,
} from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { optionalControllerFact, readControllerFact } from '../state.ts';
import { ChildPodError, deleteOwnedResource } from './child-access.ts';
import { observeChildCreate } from './child-host-proof.ts';
import {
  preparationJournal,
  preparationPodName,
  preparationPodNamespace,
} from './child-pod-names.ts';
import type { PreparationPod } from './child-pod-names.ts';
import { computeCreatedResourceSchema } from './compute.schema.ts';
import { childResourceAbsentSchema, resourceCreateObservationSchema } from './child.schema.ts';
import {
  preparationPodIntentSchema,
  preparationPodObservationSchema,
} from './preparation-pod.schema.ts';
import { releasePreparationBuilder } from './preparation-builder-pod.ts';

export { ChildPodError } from './child-access.ts';
export { prepareChildPod } from './child-create.ts';
export { childHostProof } from './child-host-proof.ts';
export {
  childNetworkPolicy,
  childPodServiceAccount,
  childPodSpec,
  inspectorEgressRule,
} from './child-pod-manifests.ts';
export {
  childEntryPids,
  childEntryProfile,
  preparationBuilderImage,
  preparationBuilderJournal,
  preparationBuilderNamespace,
  preparationBuilderPodName,
  preparationBuilderServiceAccount,
  preparationId,
  preparationJournal,
  preparationPodName,
  preparationPodNamespace,
  preparationPodRegistryHost,
} from './child-pod-names.ts';
export type {
  ChildEntry,
  ChildPod,
  ChildPodProfile,
  ChildPodStop,
  PreparationPod,
} from './child-pod-names.ts';
export { verifyChildNodePids } from './child-pod-placement.ts';
export {
  childJournalExists,
  childRetained,
  releaseChildPod,
  stopChildPod,
} from './child-retire.ts';
export { releasePreparationBuilder, verifyPreparationBuilder } from './preparation-builder-pod.ts';
export {
  preparationBuilderPodManifest,
  preparationPodManifest,
} from './preparation-pod-manifests.ts';
export { preparePreparationPod } from './preparation-pod.ts';

/**
 * A preparation pod's exec is authorized only while the live object still has the
 * UID recorded at creation. A replacement with the same name is never adopted.
 */
export const assertPreparationPodUid = async (
  config: ExecutionControllerConfig,
  pod: Pick<PreparationPod, 'namespace' | 'name' | 'uid'>,
) => {
  const response = await controllerKubectl(config, [
    '-n',
    pod.namespace,
    'get',
    'pod',
    pod.name,
    '-o',
    'json',
  ]);
  const observed = preparationPodObservationSchema.parse(parseJson(response.stdout));
  if (observed.metadata.uid !== pod.uid) {
    throw new ChildPodError(
      'PREPARATION_POD_UID_CHANGED',
      'Preparation coordinator pod UID changed; no exec was attempted.',
    );
  }
  return observed;
};

type RecoveryTarget = { unit: string; journal: string; namespace: string; name: string };

const absentPreparationPod = (target: RecoveryTarget, replacement: string | undefined) => ({
  created: false as const,
  host: controllerPreparationPodAbsentHostSchema.parse({
    kind: 'pod',
    protocol: 'controller_preparation_pod_v1',
    unit: target.unit,
    namespace: target.namespace,
    name: target.name,
    pod_absent: true,
    ...(replacement ? { replacement_uid: replacement } : {}),
    observed_at: new Date().toISOString(),
  }),
});

const stoppedPreparationPod = (
  target: RecoveryTarget,
  uid: string,
  replacement: string | undefined,
) => ({
  created: true as const,
  host: controllerPreparationPodHostSchema.parse({
    kind: 'pod',
    protocol: 'controller_preparation_pod_v1',
    unit: target.unit,
    namespace: target.namespace,
    name: target.name,
    uid,
    pod_absent: true,
    ...(replacement ? { replacement_uid: replacement } : {}),
    observed_at: new Date().toISOString(),
  }),
});

/** The live object's UID at the recorded name, or undefined when the name is free. */
const livePreparationPodUid = async (config: ExecutionControllerConfig, target: RecoveryTarget) => {
  const observed = await controllerKubectl(config, [
    '-n',
    target.namespace,
    'get',
    'pod',
    target.name,
    '--ignore-not-found',
    '-o',
    'json',
  ]);
  return observed.stdout.trim()
    ? resourceCreateObservationSchema.parse(parseJson(observed.stdout)).metadata.uid
    : undefined;
};

/**
 * The create fence is saved before any create, so with no fence the controller
 * never created a pod here: whatever holds the name is foreign. Record it for
 * audit and end terminal; never touch, delete or adopt it.
 */
const recoverUncreatedPreparationPod = async (
  config: ExecutionControllerConfig,
  target: RecoveryTarget,
  replacement: string | undefined,
) => absentPreparationPod(target, replacement ?? (await livePreparationPodUid(config, target)));

/** Delete only the recorded UID and prove it absent; a same-name replacement is never touched. */
const recoverCreatedPreparationPod = async (
  config: ExecutionControllerConfig,
  target: RecoveryTarget,
  uid: string,
) => {
  const { journal, namespace, name } = target;
  const deleted = await optionalControllerFact(
    join(journal, 'pod-deleted.json'),
    childResourceAbsentSchema,
  );
  const liveUid = await livePreparationPodUid(config, target);
  if (liveUid !== undefined && liveUid !== uid) {
    // Pod names are unique, so the recorded UID is provably gone. Record the
    // replacement for audit and end terminal; never touch, delete or adopt it.
    return stoppedPreparationPod(target, uid, liveUid);
  }
  if (liveUid !== undefined || !deleted) {
    // An absent pod still records the controller-observed deletion fact.
    await deleteOwnedResource(config, journal, 'pod', namespace, name, uid);
  }
  const absence = await readControllerFact(
    join(journal, 'pod-deleted.json'),
    childResourceAbsentSchema,
  );
  if (absence.name !== name || absence.uid !== uid) {
    throw new ChildPodError(
      'PREPARATION_POD_STOP_IDENTITY_CHANGED',
      'Preparation deletion differs from its recorded pod.',
      journal,
    );
  }
  return stoppedPreparationPod(target, uid, absence.replacement_uid);
};

/** The recorded create, adopting a fence whose receipt was lost; anything else is a replacement. */
const recordedPreparationCreate = async (config: ExecutionControllerConfig, journal: string) => {
  const intent = await optionalControllerFact(
    join(journal, 'intent.json'),
    preparationPodIntentSchema,
  );
  const created = await optionalControllerFact(
    join(journal, 'pod-created.json'),
    computeCreatedResourceSchema,
  );
  if (created || !intent) {
    return { intent, created, replacement: undefined };
  }
  // A create fence whose receipt was lost is reconciled through the same fence
  // adoption the child path uses. A pod that does not carry this fence is a
  // replacement, recorded for audit and never touched.
  const adopted = await observeChildCreate(config, { journal, kind: 'pod', intent });
  const replacement = 'foreign_uid' in adopted ? adopted.foreign_uid : undefined;
  return { intent, created: adopted.created, replacement };
};

/** The recorded pod's name, else the intent's, else the deterministic name it would have had. */
const recoveryTarget = (
  config: ExecutionControllerConfig,
  recorded: {
    unit: string;
    journal: string;
    intent: { namespace: string; name: string } | null;
    created: { namespace?: string | undefined; name: string } | null;
  },
): RecoveryTarget => {
  const { unit, journal, intent, created } = recorded;
  return {
    unit,
    journal,
    namespace: created?.namespace ?? intent?.namespace ?? preparationPodNamespace(config),
    // A recorded create always carries its name.
    name: (created ?? intent)?.name ?? preparationPodName(unit),
  };
};

/**
 * One recovery path for every pod-mode preparation. It reads the recorded pod
 * identity, adopts a create fence whose receipt was lost, deletes only the
 * recorded UID and waits for absence, or proves the deterministic name never
 * appeared. A same-name pod with another UID is recorded as the replacement and
 * ends the action terminal; recovery never touches or adopts it. Every proof
 * carries the controller's observation time, so a stale journal fact never
 * blocks closure. A Kubernetes API error is left to the next controller tick.
 */
export const recoverPreparationPod = async (config: ExecutionControllerConfig, unit: string) => {
  // The builder is part of this preparation: every terminal path releases it
  // by UID before proving the coordinator gone. A foreign builder is recorded
  // and never adopted or touched.
  await releasePreparationBuilder(config, unit);
  const journal = preparationJournal(config, unit);
  const { intent, created, replacement } = await recordedPreparationCreate(config, journal);
  const target = recoveryTarget(config, { unit, journal, intent, created });
  return created
    ? recoverCreatedPreparationPod(config, target, created.uid)
    : recoverUncreatedPreparationPod(config, target, replacement);
};
