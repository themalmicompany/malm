import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { computeNamespace } from '../config.schema.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { ChildPodError, clusterScopedChildResource, releaseChildAccess } from './child-access.ts';
import type { ChildResourceKind } from './child-access.ts';
import { childEntryPids } from './child-pod-names.ts';
import { discardChildPod, stopChildPod } from './child-retire.ts';
import { computeCreatedResourceSchema, computeResourceRequestSchema } from './compute.schema.ts';
import {
  childIntentSchema,
  childJournal,
  childName,
  childNodePidsSchema,
  childRuntimeIdentitySchema,
  childStopProofSchema,
  childUnitSchema,
  resourceCreateObservationSchema,
} from './child.schema.ts';
import type { ChildRuntimeIdentity } from './child.schema.ts';

type CreateIntent = { namespace: string; name: string; intent_id: string };

/** Whether the object at the name lacks this intent's exact create fence. */
const foreignCreate = (
  resource: ReturnType<typeof resourceCreateObservationSchema.parse>,
  intent: CreateIntent,
  createId: string,
) =>
  resource.metadata.name !== intent.name ||
  (resource.metadata.namespace !== undefined && resource.metadata.namespace !== intent.namespace) ||
  resource.metadata.annotations?.['malm.io/runtime-create'] !== createId ||
  resource.metadata.labels?.['malm.io/runtime-intent'] !== intent.intent_id ||
  Boolean(resource.metadata.deletionTimestamp);

/**
 * Read a resource through its own journaled create fence: the object must carry the
 * exact `malm.io/runtime-create` annotation that `<kind>-requested.json` recorded
 * before the API call, and the intent label the fence belongs to. Anything else at
 * the name is a replacement, reported by UID so a caller can record it without
 * touching it. The adopted receipt is journaled once, here.
 */
export const observeChildCreate = async (
  config: ExecutionControllerConfig,
  input: { journal: string; kind: ChildResourceKind; intent: CreateIntent },
) => {
  const { journal, kind, intent } = input;
  const requested = await optionalControllerFact(
    join(journal, kind + '-requested.json'),
    computeResourceRequestSchema,
  );
  const createId = requested?.metadata.annotations?.['malm.io/runtime-create'];
  if (!requested || !createId) {
    return { created: null };
  }
  const observed = await controllerKubectl(config, [
    '-n',
    intent.namespace,
    'get',
    kind,
    intent.name,
    '--ignore-not-found',
    '-o',
    'json',
  ]);
  if (!observed.stdout.trim()) {
    return { created: null };
  }
  const resource = resourceCreateObservationSchema.parse(parseJson(observed.stdout));
  if (foreignCreate(resource, intent, createId)) {
    return { created: null, foreign_uid: resource.metadata.uid };
  }
  const created = computeCreatedResourceSchema.parse({
    namespace: intent.namespace,
    name: intent.name,
    intent_id: intent.intent_id,
    uid: resource.metadata.uid,
  });
  await saveControllerFact(join(journal, kind + '-created.json'), created);
  return { created };
};

const assertChildAbsent = async (
  config: ExecutionControllerConfig,
  unit: string,
  intent: { namespace: string; name: string } | undefined,
) => {
  const space = intent?.namespace ?? computeNamespace(config);
  const name = intent?.name ?? childName(unit);
  const journal = childJournal(config, unit);
  for (const kind of [
    'pod',
    'networkpolicy',
    'serviceaccount',
    'role',
    'rolebinding',
    'clusterrole',
    'clusterrolebinding',
  ] as const) {
    const observed = await controllerKubectl(config, [
      ...(clusterScopedChildResource(kind) ? [] : ['-n', space]),
      'get',
      kind,
      name,
      '--ignore-not-found',
      '-o',
      'json',
    ]);
    if (observed.stdout.trim()) {
      throw new ChildPodError(
        'CHILD_POD_UNJOURNALED',
        'Child pod, policy or access remains without its original journal.',
        journal,
        'confirm the object carries no journaled create fence, then delete it by UID before retrying.',
      );
    }
  }
};

/** The unit's journaled create, stop and pid facts, adopting a create whose receipt was lost. */
const childUnitFacts = async (
  config: ExecutionControllerConfig,
  journal: string,
  intent: CreateIntent,
) => {
  let created = await optionalControllerFact(
    join(journal, 'pod-created.json'),
    computeCreatedResourceSchema,
  );
  let policy = await optionalControllerFact(
    join(journal, 'networkpolicy-created.json'),
    computeCreatedResourceSchema,
  );
  created ??= (await observeChildCreate(config, { journal, kind: 'pod', intent })).created;
  policy ??= (await observeChildCreate(config, { journal, kind: 'networkpolicy', intent })).created;
  const stopped = await optionalControllerFact(
    join(journal, 'pod-stopped.json'),
    childStopProofSchema,
  );
  const pids = await optionalControllerFact(join(journal, 'node-pids.json'), childNodePidsSchema);
  return { created, policy, stopped, pids };
};

type ChildUnitFacts = Awaited<ReturnType<typeof childUnitFacts>>;

const assertChildPids = (journal: string, expectedPids: number, facts: ChildUnitFacts) => {
  const { pids, stopped } = facts;
  if (
    (pids && pids.pod_pids_limit !== expectedPids) ||
    (stopped && stopped.identity.pod_pids_limit !== expectedPids)
  ) {
    throw new ChildPodError(
      'CHILD_POD_PIDS_MISMATCH',
      `Child pod pid evidence (${String(pids?.pod_pids_limit ?? stopped?.identity.pod_pids_limit)}) differs from the ${String(expectedPids)} its entry requires; retain its journal.`,
      journal,
    );
  }
};

type CreatedChildFacts = ChildUnitFacts & {
  created: NonNullable<ChildUnitFacts['created']>;
  space: string;
};

/** A stopped pod's proof must name the recorded pod; its journaled grants are then released. */
const stoppedChildIdentity = async (
  config: ExecutionControllerConfig,
  journal: string,
  facts: CreatedChildFacts & { stopped: NonNullable<ChildUnitFacts['stopped']> },
) => {
  const { created, policy, stopped, space } = facts;
  if (
    stopped.identity.name !== created.name ||
    stopped.identity.namespace !== space ||
    stopped.identity.uid !== created.uid ||
    (policy !== null && stopped.identity.policy_uid !== policy.uid)
  ) {
    throw new ChildPodError(
      'CHILD_POD_STOP_IDENTITY_CHANGED',
      'Child stop proof differs from its recorded pod.',
      journal,
    );
  }
  // A crash between the pod stop and its grant release leaves the grants journaled.
  await releaseChildAccess(config, journal, { namespace: space, name: created.name });
  return stopped.identity;
};

/**
 * A verified pod without a stop proof was orphaned by a controller crash, not left
 * running by this site: it is retired here by UID unless an export retained it.
 */
const retireOrphanedChild = async (
  config: ExecutionControllerConfig,
  journal: string,
  facts: CreatedChildFacts,
) => {
  const { created, policy, pids, space } = facts;
  if (!pids || !policy) {
    throw new ChildPodError(
      'CHILD_POD_IDENTITY_INCOMPLETE',
      'Child pod identity is incomplete; retain its journal.',
      journal,
    );
  }
  const identity = childRuntimeIdentitySchema.parse({
    namespace: space,
    name: created.name,
    uid: created.uid,
    node_name: pids.node_name,
    node_uid: pids.node_uid,
    policy_uid: policy.uid,
    pod_pids_limit: pids.pod_pids_limit,
  });
  await stopChildPod(config, { ...identity, journal });
  return identity;
};

/** Prove one unit absent or stopped; returns the stopped pod's identity, if it had one. */
const proveChildUnit = async (
  config: ExecutionControllerConfig,
  member: string,
): Promise<ChildRuntimeIdentity | undefined> => {
  const journal = childJournal(config, member);
  const intent = await optionalControllerFact(join(journal, 'intent.json'), childIntentSchema);
  if (!intent) {
    await assertChildAbsent(config, member, undefined);
    return undefined;
  }
  const facts = await childUnitFacts(config, journal, intent);
  assertChildPids(journal, childEntryPids(intent.entry), facts);
  const { created, stopped, pids } = facts;
  if (!created) {
    // Discard any policy or grant a crash created before the pod was recorded, then
    // prove every name absent.
    await discardChildPod(config, { journal, namespace: intent.namespace, name: intent.name });
    await assertChildAbsent(config, member, intent);
    return undefined;
  }
  const space = created.namespace ?? intent.namespace;
  if (!stopped && !pids) {
    // Created but never verified, so it never received its invocation: no work is
    // lost, and confirm-only sites discard it too, as they retire verified orphans.
    await discardChildPod(config, { journal, namespace: space, name: created.name });
    await assertChildAbsent(config, member, intent);
    return undefined;
  }
  if (stopped) {
    return stoppedChildIdentity(config, journal, { ...facts, created, stopped, space });
  }
  return retireOrphanedChild(config, journal, { ...facts, created, space });
};

/**
 * One proof for every recorded child unit. A unit without a create proof must be
 * absent by its deterministic name; a created pod is stopped and verified, and a
 * pod or policy from a never-verified attempt is discarded by UID.
 *
 * Confirm-only and stop sites share it. It refuses a retained pod, but retires
 * pods a controller crash left behind:
 * one created but never verified (it never received its invocation), and a
 * verified orphan whose stop proof is missing (a crash between `node-pids.json`
 * and `pod-stopped.json` leaves a `sleep infinity` pod that would otherwise block
 * every retry).
 */
export const childHostProof = async (
  config: ExecutionControllerConfig,
  unit: string,
  units: string[] = [unit],
) => {
  const pods: ChildRuntimeIdentity[] = [];
  for (const member of [...new Set(units)]) {
    const identity = await proveChildUnit(config, member);
    if (identity) {
      pods.push(identity);
    }
  }
  return {
    kind: 'pod' as const,
    protocol: 'controller_child_pod_v1' as const,
    unit: childUnitSchema.parse(unit),
    pods,
    node_runtime_absent: true as const,
    workspace_absent: true as const,
    observed_at: new Date().toISOString(),
  };
};
