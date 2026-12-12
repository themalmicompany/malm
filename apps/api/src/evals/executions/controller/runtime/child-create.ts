import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { parseJson } from '@malm/contracts';
import { computeNamespace } from '../config.schema.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { createOwnedResource, ownedResourceUid } from './owned-resource.ts';
import { ChildPodError, createChildAccess } from './child-access.ts';
import { childHostProof } from './child-host-proof.ts';
import {
  assertChildGrant,
  childNetworkPolicy,
  childPodSpec,
  childPolicyEgress,
  labels,
} from './child-pod-manifests.ts';
import { childEntryPids, childEntryProfile, childEnvironmentPod } from './child-pod-names.ts';
import type { ChildEntry, ChildPod, ChildPodProfile } from './child-pod-names.ts';
import {
  checkChildNodePids,
  observeChildPlacement,
  verifyChildNodePids,
} from './child-pod-placement.ts';
import { archiveChildAttempt, discardChildPod, stopChildPod } from './child-retire.ts';
import { childIntentEnvironment, placeEnvironmentChild } from './child-environment.ts';
import {
  childIntentSchema,
  childJournal,
  childName,
  childPlacementSchema,
  childPolicyEgressSchema,
  childPolicyObservationSchema,
  childUnitSchema,
} from './child.schema.ts';
import type { ChildPidsLimit } from './child.schema.ts';

type ChildPodRequest = {
  unit: string;
  entry: ChildEntry;
  profile?: ChildPodProfile;
  /** The granted reviewer's pod and placed node, from the controller's placement. */
  reviewer?: { name: string; node: string };
  directory: string;
  diskMiB: number;
  address?: string;
  egress?: { cidr: string; port: number }[];
};

/** One child attempt: its journaled intent and the names every create uses. */
type ChildTarget = {
  request: ChildPodRequest;
  unit: string;
  profile: ChildPodProfile;
  pids: ChildPidsLimit;
  space: string;
  name: string;
  journal: string;
  intent_id: string;
  image: string;
  signal: AbortSignal;
};

/** Journal a new attempt's intent; an earlier attempt is stopped, proven and archived first. */
const recordChildIntent = async (
  config: ExecutionControllerConfig,
  target: Omit<ChildTarget, 'intent_id' | 'pids' | 'signal'>,
) => {
  const { request, profile, unit, space, name, journal, image } = target;
  const existing = await optionalControllerFact(join(journal, 'intent.json'), childIntentSchema);
  if (existing) {
    if (
      existing.unit !== unit ||
      existing.namespace !== space ||
      existing.name !== name ||
      existing.disk_mib !== request.diskMiB ||
      existing.artifact_sha256 !== config.CONTROLLER_RUNTIME_SHA256
    ) {
      throw new ChildPodError(
        'CHILD_POD_INTENT_CONFLICT',
        'Child intent differs from this exact unit, bound and artifact.',
        journal,
      );
    }
    // A unit may run more than one sealed entry in order (analysis preparation, then the
    // analyst), and a deploy may republish the image while the cited artifact stays. The
    // earlier attempt is stopped and proven before it is archived.
    await childHostProof(config, unit, [unit]);
    await archiveChildAttempt(journal, existing.intent_id);
  }
  const intent_id = randomUUID();
  const intent = childIntentSchema.parse({
    protocol: 'controller_child_pod_v1',
    unit,
    entry: request.entry,
    namespace: space,
    name,
    intent_id,
    image,
    disk_mib: request.diskMiB,
    artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    ...childIntentEnvironment(profile, request),
  });
  await saveControllerFact(join(journal, 'intent.json'), intent);
  return intent;
};

const childPolicyOpen = (
  policy: ReturnType<typeof childPolicyObservationSchema.parse>,
  name: string,
  expected: unknown,
) =>
  !policy.spec.policyTypes.includes('Ingress') ||
  !policy.spec.policyTypes.includes('Egress') ||
  policy.spec.podSelector.matchLabels['malm.io/runtime-name'] !== name ||
  Boolean(policy.spec.ingress?.length) ||
  !isDeepStrictEqual(childPolicyEgressSchema.parse(policy.spec.egress ?? []), expected);

/** Create the child's policy and read it back by UID before any pod exists. */
const createChildPolicy = async (config: ExecutionControllerConfig, target: ChildTarget) => {
  const { request, space, name, journal, intent_id } = target;
  const identity = { namespace: space, name, intent_id };
  const body = childNetworkPolicy({
    namespace: space,
    name,
    intent: intent_id,
    egress: request.egress,
  });
  const policyUid = await createOwnedResource(
    config,
    { journal, kind: 'networkpolicy', identity, body },
    target.signal,
  );
  const observedPolicy = parseJson(
    (await controllerKubectl(config, ['-n', space, 'get', 'networkpolicy', name, '-o', 'json']))
      .stdout,
  );
  if (ownedResourceUid(observedPolicy, identity) !== policyUid) {
    throw new ChildPodError(
      'CHILD_POD_POLICY_CHANGED',
      'Child network policy UID changed before the pod was created.',
      journal,
    );
  }
  const policy = childPolicyObservationSchema.parse(observedPolicy);
  if (childPolicyOpen(policy, name, childPolicyEgress(request.egress))) {
    throw new ChildPodError(
      'CHILD_POD_POLICY_OPEN',
      'Child network policy does not bound traffic for its exact pod.',
      journal,
    );
  }
  await saveControllerFact(join(journal, 'networkpolicy-verified.json'), {
    uid: policyUid,
    observed_at: new Date().toISOString(),
  });
  return policyUid;
};

/** Create the policy, any per-child grant and the pod, then wait for its placement. */
const placeChildPod = async (
  config: ExecutionControllerConfig,
  target: ChildTarget,
): Promise<ChildPod> => {
  const { request, pids, space, name, journal, intent_id, image, signal } = target;
  const policyUid = await createChildPolicy(config, target);
  if (request.reviewer) {
    await createChildAccess(
      config,
      {
        journal,
        namespace: space,
        name,
        intent: intent_id,
        reviewer: request.reviewer.name,
        node: request.reviewer.node,
      },
      signal,
    );
  }
  const pod = {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { namespace: space, name, labels: labels(name, intent_id) },
    spec: childPodSpec({ image, name, directory: request.directory }),
  };
  const identity = { namespace: space, name, intent_id };
  const podUid = await createOwnedResource(
    config,
    { journal, kind: 'pod', identity, body: pod },
    signal,
  );
  const placement = await observeChildPlacement(config, {
    name,
    namespace: space,
    uid: podUid,
    intent: intent_id,
    image,
    pids,
    journal,
    signal,
  });
  return {
    unit: target.unit,
    entry: request.entry,
    namespace: space,
    name,
    uid: podUid,
    node_name: placement.node_name,
    node_uid: placement.node_uid,
    policy_uid: policyUid,
    pod_pids_limit: pids,
    intent_id,
    journal,
    directory: request.directory,
  };
};

/**
 * Prove the placed node's pid policy, then journal the verified placement. The environment
 * reports the kubelet's limit with its placement; an online pod's node is read here.
 */
const recordChildPlacement = async (
  config: ExecutionControllerConfig,
  handle: ChildPod,
  observed?: number | null,
) => {
  const pidsInput = {
    node: { name: handle.node_name, uid: handle.node_uid },
    journal: handle.journal,
    expected: handle.pod_pids_limit,
  };
  const pidsProof =
    observed === undefined
      ? await verifyChildNodePids(config, pidsInput)
      : await checkChildNodePids({ ...pidsInput, observed });
  await saveControllerFact(join(handle.journal, 'node-pids.json'), pidsProof);
  await saveControllerFact(
    join(handle.journal, 'placement.json'),
    childPlacementSchema.parse({
      namespace: handle.namespace,
      name: handle.name,
      uid: handle.uid,
      node_name: handle.node_name,
      node_uid: handle.node_uid,
      policy_uid: handle.policy_uid,
      pod_pids_limit: handle.pod_pids_limit,
      intent_id: handle.intent_id,
      artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    }),
  );
};

/** Stop a placed pod with its full proof, or discard one that never received its invocation. */
const cleanupChildPod = async (
  config: ExecutionControllerConfig,
  target: ChildTarget,
  failure: { error: unknown; handle: ChildPod | undefined },
) => {
  try {
    if (failure.handle) {
      // A verified node identity can prove the full stop.
      await stopChildPod(config, failure.handle);
    } else {
      // Placement never completed, so the pod never received its invocation.
      await discardChildPod(config, {
        journal: target.journal,
        namespace: target.space,
        name: target.name,
      });
    }
  } catch (cleanup) {
    throw new ChildPodError(
      'CHILD_POD_CLEANUP_UNCONFIRMED',
      (failure.error instanceof Error ? failure.error.message : 'Child preparation failed.') +
        ' Cleanup also failed: ' +
        (cleanup instanceof Error ? cleanup.message : 'unknown error.'),
      target.journal,
    );
  }
};

/**
 * Create the policy for this kind, then the pod, verify its node pid policy, and
 * stage nothing yet. Offline and inspector kinds are placed by Malm's Kubernetes
 * environment. An online kind first creates its own ServiceAccount, Role and
 * RoleBinding, reads them back and journals their UIDs. The caller stops the pod
 * in `finally`; a failed stop retains it.
 */
export const prepareChildPod = async (
  config: ExecutionControllerConfig,
  request: ChildPodRequest,
  signal: AbortSignal,
) => {
  const image = config.CONTROLLER_COMPUTE_IMAGE;
  if (!image) {
    throw new ChildPodError(
      'CHILD_POD_IMAGE_MISSING',
      'Pod child execution requires the sealed compute image.',
    );
  }
  const profile = request.profile ?? childEntryProfile(request.entry);
  const unit = childUnitSchema.parse(request.unit);
  const pids = childEntryPids(request.entry);
  assertChildGrant(request, profile);
  const space = computeNamespace(config);
  const name = childName(unit);
  const journal = childJournal(config, unit);
  signal.throwIfAborted();
  await mkdir(journal, { recursive: true, mode: 0o700 });
  const names = { request, profile, unit, space, name, journal, image };
  const intent = await recordChildIntent(config, names);
  const target = { ...names, pids, intent_id: intent.intent_id, signal };
  const environment = childEnvironmentPod(intent);
  let handle: ChildPod | undefined;
  try {
    const placed = environment
      ? await placeEnvironmentChild(config, { ...target, pod: environment })
      : { handle: await placeChildPod(config, target), observed: undefined };
    handle = placed.handle;
    await recordChildPlacement(config, handle, placed.observed);
    return handle;
  } catch (error) {
    await cleanupChildPod(config, target, { error, handle });
    throw error;
  }
};
