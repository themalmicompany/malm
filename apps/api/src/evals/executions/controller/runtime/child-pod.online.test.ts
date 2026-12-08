import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type * as Control from '../control.ts';
import { childAccessObjects } from './child-access.ts';
import { computeResourceRequestSchema } from './compute.schema.ts';
import { host } from './child-pod-host.fixture.ts';
import {
  accessUids,
  config,
  currentIntent,
  currentPodLabels,
  directory,
  image,
  intentId,
  journal,
  kubectl,
  labels,
  name,
  namespace,
  now,
  observedAccess,
  podUid,
  policyUid,
  prepareIntent,
  resetChildPodHost,
  reviewer,
  reviewerNode,
  unit,
} from './child-pod.fixture.ts';
import {
  deletedKind,
  kindOf,
  mockOwnedKubectl,
  observedOnlinePod,
  observedOnlinePolicy,
  prepareOnline,
} from './child-pod-online.fixture.ts';
import { childHostProof, childPodSpec, prepareChildPod, stopChildPod } from './child-pod.ts';

vi.mock('../control.ts', async (importOriginal) => {
  const { host: double } = await import('./child-pod-host.fixture.ts');
  return {
    ...(await importOriginal<typeof Control>()),
    controllerKubectl: double.kubectl,
    kubernetesControl: double.control,
  };
});
vi.mock('../state.ts', async () => (await import('./child-pod-host.fixture.ts')).stateDouble());
vi.mock('./compute-access.ts', async (importOriginal) => {
  const { host: double } = await import('./child-pod-host.fixture.ts');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    createComputeResource: double.create,
  };
});
vi.mock('node:fs/promises', async () => {
  const { host: double } = await import('./child-pod-host.fixture.ts');
  return { mkdir: double.mkdir, readdir: double.readdir, rename: double.rename };
});

beforeEach(resetChildPodHost);

afterEach(() => {
  vi.useRealTimers();
});

test('an online child creates its own scoped identity and policy before the pod', async () => {
  mockOwnedKubectl(observedOnlinePod, { policy: observedOnlinePolicy });
  const prepared = await prepareOnline();

  expect(prepared.name).toBe(name);
  expect(host.create.mock.calls.map(([, , kind]) => kind)).toStrictEqual([
    'networkpolicy',
    'serviceaccount',
    'role',
    'rolebinding',
    'clusterrole',
    'clusterrolebinding',
    'pod',
  ]);

  const body = (kind: string) => host.create.mock.calls.find(([, , value]) => value === kind)?.[4];
  expect(body('serviceaccount')).toStrictEqual({
    apiVersion: 'v1',
    kind: 'ServiceAccount',
    metadata: {
      namespace,
      name,
      labels: currentPodLabels(),
    },
    automountServiceAccountToken: false,
  });
  expect(body('role')).toStrictEqual({
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'Role',
    metadata: {
      namespace,
      name,
      labels: currentPodLabels(),
    },
    rules: [
      {
        apiGroups: [''],
        resources: ['pods'],
        resourceNames: [reviewer],
        verbs: ['get'],
      },
      {
        apiGroups: [''],
        resources: ['persistentvolumeclaims'],
        resourceNames: [reviewer],
        verbs: ['get'],
      },
      {
        apiGroups: [''],
        resources: ['pods/exec'],
        resourceNames: [reviewer],
        verbs: ['get', 'create'],
      },
    ],
  });
  expect(body('clusterrole')).toStrictEqual({
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'ClusterRole',
    metadata: { name, labels: currentPodLabels() },
    rules: [
      {
        apiGroups: [''],
        resources: ['nodes'],
        resourceNames: [reviewerNode],
        verbs: ['get'],
      },
    ],
  });
  expect(body('clusterrolebinding')).toStrictEqual({
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'ClusterRoleBinding',
    metadata: { name, labels: currentPodLabels() },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name },
    subjects: [{ kind: 'ServiceAccount', name, namespace }],
  });
  expect(body('rolebinding')).toStrictEqual({
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: {
      namespace,
      name,
      labels: currentPodLabels(),
    },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name },
    subjects: [{ kind: 'ServiceAccount', name, namespace }],
  });
  expect(body('networkpolicy')).toStrictEqual({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { namespace, name, labels: currentPodLabels() },
    spec: {
      podSelector: { matchLabels: { 'malm.io/runtime-name': name, 'malm-runtime': 'child' } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [
        {
          to: [{ ipBlock: { cidr: '172.18.0.0/16' } }],
          ports: [{ protocol: 'TCP', port: 6443 }],
        },
      ],
    },
  });
  const pod = body('pod');
  expect(pod?.['spec']).toStrictEqual(
    childPodSpec({
      image,
      name,
      directory,
      diskMiB: 1024,
      profile: 'online',
    }),
  );
  expect(host.facts.get(join(journal, 'access.json'))).toStrictEqual({
    intent_id: currentIntent(),
    reviewer_pod: reviewer,
    serviceaccount_uid: accessUids.serviceaccount,
    role_uid: accessUids.role,
    rolebinding_uid: accessUids.rolebinding,
    clusterrole_uid: accessUids.clusterrole,
    clusterrolebinding_uid: accessUids.clusterrolebinding,
    observed_at: now,
  });
});

test('an online stop releases the pod, policy and five grants by UID', async () => {
  mockOwnedKubectl(observedOnlinePod, { policy: observedOnlinePolicy });
  const prepared = await prepareOnline();

  await expect(stopChildPod(config, prepared)).resolves.toMatchObject({
    identity: { uid: podUid, policy_uid: policyUid },
    policy_absent: true,
  });

  // The sealed helper proves the pod and policy absent; the controller releases the
  // five grants itself, each by its journaled UID, cluster-scoped ones without `-n`.
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toMatchObject({
    identity: { uid: podUid, policy_uid: policyUid },
    policy_absent: true,
  });
  for (const [kind, uid] of [
    ['serviceaccount', accessUids.serviceaccount],
    ['role', accessUids.role],
    ['rolebinding', accessUids.rolebinding],
    ['clusterrole', accessUids.clusterrole],
    ['clusterrolebinding', accessUids.clusterrolebinding],
  ] as const) {
    expect(host.facts.get(join(journal, kind + '-deleted.json'))).toStrictEqual({
      name,
      uid,
      absent: true,
      observed_at: now,
    });
    expect(host.facts.get(join(journal, kind + '-delete-' + uid + '.json'))).toStrictEqual({
      apiVersion: 'v1',
      kind: 'DeleteOptions',
      preconditions: { uid },
    });
  }
  const lines = host.kubectl.mock.calls.map(([, args]) => args.join(' '));
  const raw = lines.filter((line) => line.includes('delete --raw'));
  expect(raw).toHaveLength(5);
  for (const kind of [
    'serviceaccounts',
    'roles',
    'rolebindings',
    'clusterroles',
    'clusterrolebindings',
  ]) {
    expect(raw.some((line) => line.includes('/' + kind + '/' + name))).toBe(true);
  }
  // Neither read-back nor deletion of a cluster-scoped grant carries a namespace.
  for (const kind of ['clusterrole', 'clusterrolebinding']) {
    expect(lines.some((line) => line.includes(' -n ') && line.includes(kind + ' ' + name))).toBe(
      false,
    );
  }
  // Every cluster-scoped read is namespaceless; deleteOwnedResource only records
  // success after its follow-up read is empty, so these facts are the proof that
  // nothing is left for GC or an operator.
  const clusterReads = lines.filter(
    (line) => line.includes('get clusterrole ') || line.includes('get clusterrolebinding '),
  );
  expect(clusterReads.length).toBeGreaterThan(0);
  for (const line of clusterReads) {
    expect(line).not.toContain(' -n ');
  }
});

test('a per-child Role that differs from its admitted grant is refused before the pod', async () => {
  mockOwnedKubectl(observedOnlinePod, {
    policy: observedOnlinePolicy,
    role: (observed) => ({
      ...(typeof observed === 'object' && observed !== null ? observed : {}),
      rules: [],
    }),
  });

  await expect(prepareOnline()).rejects.toThrow(
    'Child role differs from its admitted per-pod grant.',
  );
  expect(host.create.mock.calls.some(([, , kind]) => kind === 'pod')).toBe(false);
  expect(host.facts.get(join(journal, 'access.json'))).toBeUndefined();
});

test('an unplaced reviewer node refuses before any child object is created', async () => {
  await expect(
    prepareChildPod(
      config,
      {
        unit,
        entry: 'controller-judge.js',
        profile: 'online',
        reviewer: { name: reviewer, node: '' },
        directory,
        diskMiB: 1024,
        egress: [{ cidr: '172.18.0.0/16', port: 6443 }],
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'CHILD_POD_ACCESS_MISSING' });
  expect(host.create).not.toHaveBeenCalled();
  expect(host.mkdir).not.toHaveBeenCalled();
});

/** Replace only the ClusterRole read-back, keeping the lifecycle double for cleanup. */
const mockClusterRoleDrift = (metadata: object) => {
  mockOwnedKubectl(observedOnlinePod, { policy: observedOnlinePolicy });
  const base = host.kubectl.getMockImplementation();
  if (!base) {
    throw new Error('missing kubectl double');
  }
  host.kubectl.mockImplementation((config, args) => {
    if (args.join(' ').includes('get clusterrole ')) {
      return kubectl({
        ...observedAccess('get clusterrole ' + name),
        metadata: { name, uid: accessUids.clusterrole, labels: currentPodLabels(), ...metadata },
      });
    }
    return base(config, args);
  });
};

test('a cluster grant whose name drifts is refused before the pod', async () => {
  mockClusterRoleDrift({ name: 'other-child' });

  await expect(prepareOnline()).rejects.toThrow(
    'Compute resource differs from its original placement intent.',
  );
  expect(host.create.mock.calls.some(([, , kind]) => kind === 'pod')).toBe(false);
  expect(host.facts.get(join(journal, 'access.json'))).toBeUndefined();
});

test('a cluster grant whose UID changes before release is refused and retained', async () => {
  mockOwnedKubectl(observedOnlinePod, { policy: observedOnlinePolicy });
  const prepared = await prepareOnline();
  mockClusterRoleDrift({ uid: randomUUID() });

  await expect(stopChildPod(config, prepared)).rejects.toMatchObject({
    code: 'CHILD_POD_ACCESS_CHANGED',
  });
  expect(host.facts.get(join(journal, 'clusterrole-deleted.json'))).toBeUndefined();
});

type GrantKind = 'serviceaccount' | 'role' | 'rolebinding' | 'clusterrole' | 'clusterrolebinding';

/** The admitted body of one leftover grant, without its metadata. */
const grantBody = (kind: GrantKind) => {
  const objects = childAccessObjects({
    namespace,
    name,
    intent: intentId,
    reviewer,
    node: reviewerNode,
  });
  return kind === 'serviceaccount'
    ? { automountServiceAccountToken: false }
    : kind === 'role'
      ? { rules: objects.role.rules }
      : kind === 'rolebinding'
        ? { roleRef: objects.rolebinding.roleRef, subjects: objects.rolebinding.subjects }
        : kind === 'clusterrole'
          ? { rules: objects.clusterrole.rules }
          : {
              roleRef: objects.clusterrolebinding.roleRef,
              subjects: objects.clusterrolebinding.subjects,
            };
};

/** A leftover grant still carrying the create fence its journal recorded. */
const leftoverGrant = (kind: GrantKind) => {
  const requested = computeResourceRequestSchema.safeParse(
    host.facts.get(join(journal, kind + '-requested.json')),
  ).data;
  return {
    ...grantBody(kind),
    metadata: {
      ...(kind === 'clusterrole' || kind === 'clusterrolebinding' ? {} : { namespace }),
      name,
      uid: accessUids[kind],
      labels: { ...labels, 'malm.io/runtime-intent': intentId },
      annotations: requested?.metadata.annotations,
    },
  };
};

test('recovery discards leftover ServiceAccount, Role, bindings and cluster grants', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  const accessKinds = [
    ['serviceaccount', accessUids.serviceaccount],
    ['role', accessUids.role],
    ['rolebinding', accessUids.rolebinding],
    ['clusterrole', accessUids.clusterrole],
    ['clusterrolebinding', accessUids.clusterrolebinding],
  ] as const;
  for (const [kind, uid] of accessKinds) {
    const cluster = kind === 'clusterrole' || kind === 'clusterrolebinding';
    host.facts.set(join(journal, kind + '-requested.json'), {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind,
      metadata: {
        ...(cluster ? {} : { namespace }),
        name,
        labels: { 'malm.io/runtime-intent': intentId },
        annotations: { 'malm.io/runtime-create': randomUUID() },
      },
    });
    host.facts.set(join(journal, kind + '-created.json'), {
      ...(cluster ? {} : { namespace }),
      name,
      intent_id: intentId,
      uid,
    });
  }
  const deleted = new Set<string>();
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('delete')) {
      const removed = deletedKind(line);
      if (removed) {
        deleted.add(removed);
      }
      return Promise.resolve({ stdout: '' });
    }
    const kind = kindOf(line);
    if (!kind || kind === 'pod' || kind === 'networkpolicy') {
      return Promise.resolve({ stdout: '' });
    }
    if (deleted.has(kind)) {
      return Promise.resolve({ stdout: '' });
    }
    return kubectl(leftoverGrant(kind));
  });

  await expect(childHostProof(config, unit)).resolves.toMatchObject({ pods: [] });
  for (const [kind, uid] of accessKinds) {
    expect(host.facts.get(join(journal, kind + '-deleted.json'))).toStrictEqual({
      name,
      uid,
      absent: true,
      observed_at: now,
    });
  }
  // Nothing cluster-scoped survives recovery: both reads are empty and namespaceless.
  for (const kind of ['clusterrole', 'clusterrolebinding']) {
    const observed = await host.kubectl(config, [
      'get',
      kind,
      name,
      '--ignore-not-found',
      '-o',
      'json',
    ]);
    expect(observed.stdout).toBe('');
  }
  expect(host.control).not.toHaveBeenCalled();
});
