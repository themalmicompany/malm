import { isIP } from 'node:net';
import { ChildPodError } from './child-access.ts';
import type { ChildPodProfile } from './child-pod-names.ts';

const offlineMetrics = { cpu: '500m', memory: '768Mi' };
const inspectorMetrics = { cpu: '500m', memory: '256Mi' };
export const labels = (name: string, intent: string) => ({
  'malm.io/runtime-intent': intent,
  'malm.io/runtime-name': name,
  'malm-runtime': 'child',
});

/** The projected token mount an online child uses for its own scoped reviewer grant. */
export const childServiceAccountMount = '/var/run/secrets/kubernetes.io/serviceaccount';

/** The namespace's default ServiceAccount; Kubernetes records it on every pod. */
const childDefaultServiceAccount = 'default';

/**
 * The ServiceAccount the API server records for a child. Offline and inspector
 * children stay tokenless: `automountServiceAccountToken` is false and no
 * projected volume exists. Kubernetes still names the namespace's default
 * account on the stored object, so the intent names it too; an online child
 * uses its own per-child grant instead.
 */
export const childPodServiceAccount = (profile: ChildPodProfile, name?: string) =>
  profile === 'online' ? name : childDefaultServiceAccount;

type ChildGrantRequest = {
  reviewer?: { name: string; node: string } | undefined;
  egress?: { cidr: string; port: number }[] | undefined;
};

const assertOnlineGrant = (request: ChildGrantRequest) => {
  const reviewer = request.reviewer;
  if (!reviewer || !/^trial-[a-f0-9]{32}$/u.test(reviewer.name)) {
    throw new ChildPodError(
      'CHILD_POD_ACCESS_MISSING',
      'An online child pod requires the one granted reviewer pod it may reach.',
    );
  }
  if (!reviewer.node || reviewer.node.length > 253) {
    // Never widen the grant when the placement has not recorded a node.
    throw new ChildPodError(
      'CHILD_POD_ACCESS_MISSING',
      'An online child pod requires the reviewer node recorded by its controller placement.',
    );
  }
  if (!(request.egress ?? []).length) {
    throw new ChildPodError(
      'CHILD_POD_EGRESS_MISSING',
      'An online child pod requires its admitted kube API egress destinations.',
    );
  }
};

/** Only an online child holds a reviewer grant, and only with its recorded node and egress. */
export const assertChildGrant = (request: ChildGrantRequest, profile: ChildPodProfile) => {
  if (profile === 'online') {
    assertOnlineGrant(request);
  } else if (request.reviewer !== undefined) {
    throw new ChildPodError(
      'CHILD_POD_ACCESS_UNEXPECTED',
      'Only an online child pod receives a per-child reviewer grant.',
    );
  }
};

type ChildPodSpecInput = {
  image: string;
  name?: string;
  directory: string;
  diskMiB: number;
  profile?: ChildPodProfile;
};

const childPodContainer = (input: ChildPodSpecInput, profile: ChildPodProfile) => {
  const metrics = profile === 'inspector' ? inspectorMetrics : offlineMetrics;
  return {
    name: 'runtime',
    image: input.image,
    command: ['/usr/bin/tini', '-g', '--', '/usr/bin/sleep', 'infinity'],
    resources: { requests: metrics, limits: metrics },
    securityContext: {
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] },
    },
    env: [
      { name: 'MALM_CHILD_POD', value: '1' },
      {
        name: 'MALM_RUNTIME_POD_UID',
        valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } },
      },
      {
        name: 'MALM_RUNTIME_NODE_NAME',
        valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } },
      },
      {
        name: 'MALM_RUNTIME_NAMESPACE',
        valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } },
      },
      { name: 'MALM_HOME', value: input.directory },
      { name: 'HOME', value: input.directory },
      { name: 'PATH', value: '/usr/local/bin:/usr/bin:/bin' },
    ],
    volumeMounts: [
      { name: 'workspace', mountPath: input.directory },
      { name: 'scratch', mountPath: '/tmp' },
      ...(profile === 'online'
        ? [{ name: 'api-access', mountPath: childServiceAccountMount, readOnly: true }]
        : []),
    ],
  };
};

const childPodVolumes = (input: ChildPodSpecInput, profile: ChildPodProfile) => [
  { name: 'workspace', emptyDir: { sizeLimit: String(input.diskMiB + 16) + 'Mi' } },
  { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
  ...(profile === 'online'
    ? [
        {
          name: 'api-access',
          projected: {
            defaultMode: 0o440,
            sources: [
              { serviceAccountToken: { path: 'token', expirationSeconds: 3600 } },
              {
                configMap: {
                  name: 'kube-root-ca.crt',
                  items: [{ key: 'ca.crt', path: 'ca.crt' }],
                },
              },
            ],
          },
        },
      ]
    : []),
];

/**
 * The child pool is a dedicated tainted node set with an exact pod-max-pids.
 * An online child also carries its own ServiceAccount and one projected token;
 * nothing else is mounted from the controller or the shared child identity.
 */
export const childPodSpec = (input: ChildPodSpecInput) => {
  const profile = input.profile ?? 'offline';
  const pids = profile === 'inspector' ? '128' : '192';
  if (profile === 'online' && !input.name) {
    throw new ChildPodError(
      'CHILD_POD_ACCESS_MISSING',
      'An online child pod requires its own per-child ServiceAccount name.',
    );
  }
  return {
    nodeSelector: { 'malm.io/child-pids': pids },
    tolerations: [
      { key: 'malm.io/child-pids', operator: 'Equal', value: pids, effect: 'NoSchedule' },
    ],
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    serviceAccountName: childPodServiceAccount(profile, input.name),
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 2000,
      runAsGroup: 2000,
      fsGroup: 2000,
      fsGroupChangePolicy: 'OnRootMismatch',
      seccompProfile: { type: 'RuntimeDefault' },
    },
    containers: [childPodContainer(input, profile)],
    volumes: childPodVolumes(input, profile),
  };
};

export type PreparationPodBudget = { cpuMillis: number; memoryMiB: number; diskMiB: number };

export const preparationPodResources = (budget: PreparationPodBudget) => {
  const grant = {
    cpu: `${String(budget.cpuMillis)}m`,
    memory: `${String(budget.memoryMiB)}Mi`,
    'ephemeral-storage': `${String(budget.diskMiB)}Mi`,
  };
  return { requests: grant, limits: grant };
};

export const inspectorEgressRule = (address: string | undefined) => {
  if (!address || isIP(address) !== 4) {
    throw new ChildPodError(
      'CHILD_POD_POLICY_INVALID',
      'Child inspector policy requires its pinned IPv4 destination.',
    );
  }
  return {
    to: [{ ipBlock: { cidr: address + '/32' } }],
    ports: [{ protocol: 'TCP' as const, port: 443 as const }],
  };
};

/** The egress rules one child profile admits; the policy read-back must match them exactly. */
export const childPolicyEgress = (
  profile: ChildPodProfile,
  input: { address?: string; egress?: { cidr: string; port: number }[] },
) =>
  profile === 'inspector'
    ? [inspectorEgressRule(input.address)]
    : profile === 'online'
      ? (input.egress ?? []).map(({ cidr, port }) => ({
          to: [{ ipBlock: { cidr } }],
          ports: [{ protocol: 'TCP' as const, port }],
        }))
      : [];

/**
 * One policy per child: deny all for offline kinds, only the pinned IPv4 on TCP
 * 443 for the inspector, and only the configured kube API endpoints for online
 * kinds. Ingress is always denied. Every variant is created and read back before
 * the pod exists.
 */
export const childNetworkPolicy = (input: {
  namespace: string;
  name: string;
  intent: string;
  profile?: ChildPodProfile;
  address?: string;
  egress?: { cidr: string; port: number }[];
}) => ({
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: {
    namespace: input.namespace,
    name: input.name,
    labels: labels(input.name, input.intent),
  },
  spec: {
    podSelector: {
      matchLabels: { 'malm.io/runtime-name': input.name, 'malm-runtime': 'child' },
    },
    policyTypes: ['Ingress', 'Egress'],
    ingress: [],
    egress: childPolicyEgress(input.profile ?? 'offline', input),
  },
});
