import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { parseJson } from '@malm/contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { createOwnedResource, ownedResourceUid } from './owned-resource.ts';
import { accessKinds, childAccessObjects } from './child-access-objects.ts';
import type { ChildAccessInput } from './child-access-objects.ts';
import {
  computeCreatedResourceSchema,
  computeResourceRequestSchema,
  ownedComputeResourceSchema,
} from './compute.schema.ts';
import {
  childAccessObservationSchema,
  childAccessSchema,
  childResourceAbsentSchema,
  resourceCreateObservationSchema,
} from './child.schema.ts';
import type { ChildAccess } from './child.schema.ts';

/** The optional journal, operator step and cause, kept positional for the existing callers. */
type ChildPodErrorContext = [journal?: string, next?: string, options?: ErrorOptions];

/** A retained lifecycle error names its stable code, journal and the operator's next step. */
export class ChildPodError extends Error {
  readonly code: string;

  constructor(code: string, message: string, ...[journal, next, options]: ChildPodErrorContext) {
    super(
      journal
        ? `${message} Journal: ${journal}. Operator action: ${
            next ?? 'inspect it and stop any recorded child pod or policy before retrying.'
          }`
        : message,
      options,
    );
    this.name = 'ChildPodError';
    this.code = code;
  }
}

/** One journaled resource kind; each is created once and deleted by its recorded UID. */
export type ChildResourceKind =
  | 'pod'
  | 'networkpolicy'
  | 'serviceaccount'
  | 'role'
  | 'rolebinding'
  | 'clusterrole'
  | 'clusterrolebinding';

/** The node grant is cluster-scoped, so kubectl must never receive `-n` for it. */
export const clusterScopedChildResource = (kind: ChildResourceKind) =>
  kind === 'clusterrole' || kind === 'clusterrolebinding';

const childResourcePaths: Record<ChildResourceKind, (namespace: string, name: string) => string> = {
  pod: (namespace, name) => `/api/v1/namespaces/${namespace}/pods/${name}`,
  networkpolicy: (namespace, name) =>
    `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies/${name}`,
  serviceaccount: (namespace, name) => `/api/v1/namespaces/${namespace}/serviceaccounts/${name}`,
  role: (namespace, name) =>
    `/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/roles/${name}`,
  rolebinding: (namespace, name) =>
    `/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings/${name}`,
  clusterrole: (_namespace, name) => `/apis/rbac.authorization.k8s.io/v1/clusterroles/${name}`,
  clusterrolebinding: (_namespace, name) =>
    `/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/${name}`,
};

/** One recorded child object, deleted only by the UID its create fence journaled. */
export type OwnedChildResource = {
  kind: ChildResourceKind;
  namespace: string;
  name: string;
  uid: string;
};

const requestOwnedDelete = async (
  config: ExecutionControllerConfig,
  journal: string,
  { kind, namespace, name, uid }: OwnedChildResource,
) => {
  const request = join(journal, kind + '-delete-' + uid + '.json');
  await saveControllerFact(request, {
    apiVersion: 'v1',
    kind: 'DeleteOptions',
    preconditions: { uid },
  });
  try {
    await controllerKubectl(config, [
      'delete',
      '--raw',
      childResourcePaths[kind](namespace, name),
      '-f',
      request,
    ]);
  } catch (error) {
    // A missing RBAC verb never resolves, so name it instead of polling for a minute.
    const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
    if (stderr.includes('(Forbidden)')) {
      throw new ChildPodError(
        'CHILD_RESOURCE_DELETE_FORBIDDEN',
        `The controller is not allowed to delete the child ${kind} ${name}: its Kubernetes role lacks the delete verb on ${kind === 'networkpolicy' ? 'networkpolicies' : kind + 's'}.`,
        journal,
        'upgrade the server (malm server up) so the chart grants the controller that permission, then retry.',
        { cause: error },
      );
    }
    // A lost response is reconciled by observation without deleting a new identity.
  }
};

/** Poll until the recorded object is gone; a same-named replacement's UID is returned. */
const awaitOwnedAbsent = async (
  config: ExecutionControllerConfig,
  journal: string,
  { kind, namespace, name, uid }: OwnedChildResource,
) => {
  const deadline = Date.now() + 60000;
  for (;;) {
    const observed = await controllerKubectl(config, [
      ...(clusterScopedChildResource(kind) ? [] : ['-n', namespace]),
      'get',
      kind,
      name,
      '--ignore-not-found',
      '-o',
      'json',
    ]);
    if (!observed.stdout.trim()) {
      return undefined;
    }
    const liveUid = resourceCreateObservationSchema.parse(parseJson(observed.stdout)).metadata.uid;
    if (liveUid !== uid) {
      return liveUid;
    }
    if (Date.now() >= deadline) {
      throw new ChildPodError(
        'CHILD_POD_CLEANUP_UNCONFIRMED',
        'Child ' + kind + ' deletion remains unconfirmed.',
        journal,
      );
    }
    await delay(1000);
  }
};

/**
 * Delete only the recorded object, by UID, then prove it absent. A lost response is
 * reconciled by observation, so a same-named replacement is never deleted.
 */
export const deleteOwnedResource = async (
  config: ExecutionControllerConfig,
  journal: string,
  resource: OwnedChildResource,
) => {
  await requestOwnedDelete(config, journal, resource);
  const replacementUid = await awaitOwnedAbsent(config, journal, resource);
  const proof = join(journal, resource.kind + '-deleted.json');
  if (!(await optionalControllerFact(proof, childResourceAbsentSchema))) {
    await saveControllerFact(
      proof,
      childResourceAbsentSchema.parse({
        name: resource.name,
        uid: resource.uid,
        absent: true,
        ...(replacementUid ? { replacement_uid: replacementUid } : {}),
        observed_at: new Date().toISOString(),
      }),
    );
  }
};

const assertAccessObserved = (
  input: ChildAccessInput,
  kind: (typeof accessKinds)[number],
  observed: unknown,
) => {
  const value = childAccessObservationSchema.parse(observed);
  const objects = childAccessObjects(input);
  const binds = (expected: { roleRef: unknown; subjects: unknown }) =>
    isDeepStrictEqual(value.roleRef, expected.roleRef) &&
    isDeepStrictEqual(value.subjects, expected.subjects);
  const matches = {
    serviceaccount: () => value.automountServiceAccountToken === false,
    role: () => isDeepStrictEqual(value.rules, objects.role.rules),
    clusterrole: () => isDeepStrictEqual(value.rules, objects.clusterrole.rules),
    rolebinding: () => binds(objects.rolebinding),
    clusterrolebinding: () => binds(objects.clusterrolebinding),
  }[kind]();
  if (value.metadata.deletionTimestamp || !matches) {
    throw new ChildPodError(
      'CHILD_POD_ACCESS_CHANGED',
      `Child ${kind} differs from its admitted per-pod grant.`,
    );
  }
};

/**
 * Create the ServiceAccount, Role and bindings before the pod, read each one back
 * and journal its UID. The ClusterRole and its binding cannot carry an
 * ownerReference, and the pod does not exist yet, so the journal, UID preconditions
 * and recovery own their lifetime.
 */
export const createChildAccess = async (
  config: ExecutionControllerConfig,
  { journal, ...input }: ChildAccessInput & { journal: string },
  signal: AbortSignal,
): Promise<ChildAccess> => {
  const objects = childAccessObjects(input);
  const accessIdentity = (kind: ChildResourceKind) =>
    clusterScopedChildResource(kind)
      ? { name: input.name, intent_id: input.intent }
      : { namespace: input.namespace, name: input.name, intent_id: input.intent };
  const uids: Partial<Record<(typeof accessKinds)[number], string>> = {};
  for (const kind of accessKinds) {
    signal.throwIfAborted();
    const uid = await createOwnedResource(
      config,
      { journal, kind, identity: accessIdentity(kind), body: objects[kind] },
      signal,
    );
    uids[kind] = uid;
    const raw = parseJson(
      (
        await controllerKubectl(config, [
          ...(clusterScopedChildResource(kind) ? [] : ['-n', input.namespace]),
          'get',
          kind,
          input.name,
          '-o',
          'json',
        ])
      ).stdout,
    );
    if (ownedResourceUid(raw, accessIdentity(kind)) !== uid) {
      throw new ChildPodError(
        'CHILD_POD_ACCESS_CHANGED',
        `Child ${kind} UID changed before the pod was created.`,
        journal,
      );
    }
    assertAccessObserved(input, kind, raw);
  }
  const access = childAccessSchema.parse({
    intent_id: input.intent,
    reviewer_pod: input.reviewer,
    serviceaccount_uid: uids.serviceaccount,
    role_uid: uids.role,
    rolebinding_uid: uids.rolebinding,
    clusterrole_uid: uids.clusterrole,
    clusterrolebinding_uid: uids.clusterrolebinding,
    observed_at: new Date().toISOString(),
  });
  await saveControllerFact(join(journal, 'access.json'), access);
  return access;
};

/** Whether the live grant is not the one this journal's create fence produced. */
const grantReplaced = (fence: {
  requested: ReturnType<typeof computeResourceRequestSchema.parse>;
  observed: ReturnType<typeof ownedComputeResourceSchema.parse>;
  created: ReturnType<typeof computeCreatedResourceSchema.parse> | null;
  uid: string;
}) => {
  const createId = fence.requested.metadata.annotations?.['malm.io/runtime-create'];
  return fence.created
    ? fence.created.uid !== fence.uid
    : !createId || fence.observed.metadata.annotations?.['malm.io/runtime-create'] !== createId;
};

/** Release one recorded grant kind; a missing journal fact or object is already released. */
const releaseAccessKind = async (
  config: ExecutionControllerConfig,
  journal: string,
  {
    kind,
    namespace,
    name,
  }: { kind: (typeof accessKinds)[number]; namespace: string; name: string },
) => {
  const requested = await optionalControllerFact(
    join(journal, kind + '-requested.json'),
    computeResourceRequestSchema,
  );
  if (!requested) {
    return;
  }
  const namespaced = !clusterScopedChildResource(kind);
  const current = await controllerKubectl(config, [
    ...(namespaced ? ['-n', namespace] : []),
    'get',
    kind,
    name,
    '--ignore-not-found',
    '-o',
    'json',
  ]);
  if (!current.stdout.trim()) {
    return;
  }
  const observed = ownedComputeResourceSchema.parse(parseJson(current.stdout));
  const uid = ownedResourceUid(observed, {
    ...(namespaced ? { namespace } : {}),
    name,
    intent_id: requested.metadata.labels['malm.io/runtime-intent'],
  });
  const created = await optionalControllerFact(
    join(journal, kind + '-created.json'),
    computeCreatedResourceSchema,
  );
  if (grantReplaced({ requested, observed, created, uid })) {
    throw new ChildPodError(
      'CHILD_POD_ACCESS_CHANGED',
      'Child access changed before its release; retain the journal.',
      journal,
    );
  }
  await deleteOwnedResource(config, journal, { kind, namespace, name, uid });
};

/**
 * Release the five grants after their pod is proven stopped (or discarded), by
 * the UID each create fence recorded. Cluster-scoped objects have no pod owner,
 * so they are never left to garbage collection. Idempotent: a missing object or
 * journal fact is already released.
 */
export const releaseChildAccess = async (
  config: ExecutionControllerConfig,
  journal: string,
  { namespace, name }: { namespace: string; name: string },
) => {
  for (const kind of accessKinds) {
    await releaseAccessKind(config, journal, { kind, namespace, name });
  }
};
