import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { parseJson } from '@malm/contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { createComputeResource, ownedComputeUid } from './compute-access.ts';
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

/** A retained lifecycle error names its stable code, journal and the operator's next step. */
export class ChildPodError extends Error {
  readonly code: string;

  constructor(
    code: string,
    message: string,
    journal?: string,
    next?: string,
    options?: ErrorOptions,
  ) {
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

/**
 * Delete only the recorded object, by UID, then prove it absent. A lost response is
 * reconciled by observation, so a same-named replacement is never deleted.
 */
export const deleteOwnedResource = async (
  config: ExecutionControllerConfig,
  journal: string,
  kind: ChildResourceKind,
  namespace: string,
  name: string,
  uid: string,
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
  const deadline = Date.now() + 60000;
  let replacementUid: string | undefined;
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
      break;
    }
    const liveUid = resourceCreateObservationSchema.parse(parseJson(observed.stdout)).metadata.uid;
    if (liveUid !== uid) {
      replacementUid = liveUid;
      break;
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
  const proof = join(journal, kind + '-deleted.json');
  if (!(await optionalControllerFact(proof, childResourceAbsentSchema))) {
    await saveControllerFact(
      proof,
      childResourceAbsentSchema.parse({
        name,
        uid,
        absent: true,
        ...(replacementUid ? { replacement_uid: replacementUid } : {}),
        observed_at: new Date().toISOString(),
      }),
    );
  }
};

export type ChildAccessInput = {
  namespace: string;
  name: string;
  intent: string;
  /** The granted reviewer pod. Its claim has the same name (`execute.py:100`). */
  reviewer: string;
  /** The reviewer's placed node, taken from the controller's placement record. */
  node: string;
};

/**
 * One child pod's own identity and the exact grants its entry uses on the single
 * reviewer pod and node it was handed. The projected token is minted for this
 * ServiceAccount, never the controller's or the shared child's.
 */
export const childAccessObjects = (input: ChildAccessInput) => {
  const labels = {
    'malm.io/runtime-intent': input.intent,
    'malm.io/runtime-name': input.name,
    'malm-runtime': 'child',
  };
  const clusterMetadata = { name: input.name, labels };
  const metadata = { namespace: input.namespace, ...clusterMetadata };
  const apiVersion = 'rbac.authorization.k8s.io/v1';
  const apiGroup = 'rbac.authorization.k8s.io';
  const subjects = [{ kind: 'ServiceAccount', name: input.name, namespace: input.namespace }];
  return {
    serviceaccount: {
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata,
      automountServiceAccountToken: false,
    },
    role: {
      apiVersion,
      kind: 'Role',
      metadata,
      rules: [
        {
          // `_attach`, `_wait_ready` and execute.py read the granted reviewer pod.
          apiGroups: [''],
          resources: ['pods'],
          resourceNames: [input.reviewer],
          verbs: ['get'],
        },
        {
          // execute.py:100 reads the reviewer's claim, which shares its pod name;
          // the Harbor adapter's `_attach` (:400) reads it again.
          apiGroups: [''],
          resources: ['persistentvolumeclaims'],
          resourceNames: [input.reviewer],
          verbs: ['get'],
        },
        {
          // The Harbor adapter uploads, downloads and executes through
          // `connect_get_namespaced_pod_exec`; the subresource needs get and create.
          apiGroups: [''],
          resources: ['pods/exec'],
          resourceNames: [input.reviewer],
          verbs: ['get', 'create'],
        },
      ],
    },
    rolebinding: {
      apiVersion,
      kind: 'RoleBinding',
      metadata,
      roleRef: { apiGroup, kind: 'Role', name: input.name },
      subjects,
    },
    // The reviewer's node is cluster-scoped. One ClusterRole names exactly that node
    // and the binding grants it to this child's ServiceAccount alone.
    clusterrole: {
      apiVersion,
      kind: 'ClusterRole',
      metadata: clusterMetadata,
      rules: [
        {
          // execute.py:99 (`read_node`) and the Harbor adapter's `_attach` (:403) and
          // `_wait_ready` (:790) re-read the reviewer's placed node.
          apiGroups: [''],
          resources: ['nodes'],
          resourceNames: [input.node],
          verbs: ['get'],
        },
      ],
    },
    clusterrolebinding: {
      apiVersion,
      kind: 'ClusterRoleBinding',
      metadata: clusterMetadata,
      roleRef: { apiGroup, kind: 'ClusterRole', name: input.name },
      subjects,
    },
  };
};

const accessKinds = [
  'serviceaccount',
  'role',
  'rolebinding',
  'clusterrole',
  'clusterrolebinding',
] as const;

const assertAccessObserved = (
  input: ChildAccessInput,
  kind: (typeof accessKinds)[number],
  observed: unknown,
) => {
  const value = childAccessObservationSchema.parse(observed);
  const objects = childAccessObjects(input);
  const matches =
    kind === 'serviceaccount'
      ? value.automountServiceAccountToken === false
      : kind === 'role'
        ? isDeepStrictEqual(value.rules, objects.role.rules)
        : kind === 'clusterrole'
          ? isDeepStrictEqual(value.rules, objects.clusterrole.rules)
          : kind === 'rolebinding'
            ? isDeepStrictEqual(value.roleRef, objects.rolebinding.roleRef) &&
              isDeepStrictEqual(value.subjects, objects.rolebinding.subjects)
            : isDeepStrictEqual(value.roleRef, objects.clusterrolebinding.roleRef) &&
              isDeepStrictEqual(value.subjects, objects.clusterrolebinding.subjects);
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
  journal: string,
  input: ChildAccessInput,
  signal: AbortSignal,
): Promise<ChildAccess> => {
  const objects = childAccessObjects(input);
  const accessIdentity = (kind: ChildResourceKind) =>
    clusterScopedChildResource(kind)
      ? { name: input.name, intent_id: input.intent }
      : { namespace: input.namespace, name: input.name, intent_id: input.intent };
  const uids: {
    serviceaccount?: string;
    role?: string;
    rolebinding?: string;
    clusterrole?: string;
    clusterrolebinding?: string;
  } = {};
  for (const kind of accessKinds) {
    signal.throwIfAborted();
    const uid = await createComputeResource(
      config,
      journal,
      kind,
      accessIdentity(kind),
      objects[kind],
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
    if (ownedComputeUid(raw, accessIdentity(kind)) !== uid) {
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

/**
 * Release the five grants after their pod is proven stopped (or discarded), by
 * the UID each create fence recorded. Cluster-scoped objects have no pod owner,
 * so they are never left to garbage collection. Idempotent: a missing object or
 * journal fact is already released.
 */
export const releaseChildAccess = async (
  config: ExecutionControllerConfig,
  journal: string,
  namespace: string,
  name: string,
) => {
  for (const kind of accessKinds) {
    const requested = await optionalControllerFact(
      join(journal, kind + '-requested.json'),
      computeResourceRequestSchema,
    );
    if (!requested) {
      continue;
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
      continue;
    }
    const observed = ownedComputeResourceSchema.parse(parseJson(current.stdout));
    const uid = ownedComputeUid(observed, {
      ...(namespaced ? { namespace } : {}),
      name,
      intent_id: requested.metadata.labels['malm.io/runtime-intent'],
    });
    const created = await optionalControllerFact(
      join(journal, kind + '-created.json'),
      computeCreatedResourceSchema,
    );
    const createId = requested.metadata.annotations?.['malm.io/runtime-create'];
    if (
      created
        ? created.uid !== uid
        : !createId || observed.metadata.annotations?.['malm.io/runtime-create'] !== createId
    ) {
      throw new ChildPodError(
        'CHILD_POD_ACCESS_CHANGED',
        'Child access changed before its release; retain the journal.',
        journal,
      );
    }
    await deleteOwnedResource(config, journal, kind, namespace, name, uid);
  }
};
