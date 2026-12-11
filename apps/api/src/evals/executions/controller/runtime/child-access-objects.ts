/** The per-child ServiceAccount, Role and bindings a reviewer-attached child pod receives. */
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

export const accessKinds = [
  'serviceaccount',
  'role',
  'rolebinding',
  'clusterrole',
  'clusterrolebinding',
] as const;
