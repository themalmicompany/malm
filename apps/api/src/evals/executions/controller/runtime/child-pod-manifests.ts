import { ChildPodError } from './child-access.ts';
import type { ChildPodProfile } from './child-pod-names.ts';

const onlineMetrics = { cpu: '500m', memory: '768Mi' };
export const labels = (name: string, intent: string) => ({
  'malm.io/runtime-intent': intent,
  'malm.io/runtime-name': name,
  'malm-runtime': 'child',
});

/** The projected token mount an online child uses for its own scoped reviewer grant. */
export const childServiceAccountMount = '/var/run/secrets/kubernetes.io/serviceaccount';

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

type ChildPodSpecInput = { image: string; name: string; directory: string };

const childPodContainer = (input: ChildPodSpecInput) => ({
  name: 'runtime',
  image: input.image,
  command: ['/usr/bin/tini', '-g', '--', '/usr/bin/sleep', 'infinity'],
  resources: { requests: onlineMetrics, limits: onlineMetrics },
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
    { name: 'api-access', mountPath: childServiceAccountMount, readOnly: true },
  ],
});

const childPodVolumes = () => [
  { name: 'workspace', emptyDir: {} },
  { name: 'scratch', emptyDir: {} },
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
];

/**
 * The online child pod: on the dedicated tainted 192-pid node set, with its own
 * per-child ServiceAccount and one projected token; nothing else is mounted from
 * the controller or the shared child identity. Offline and inspector pods are
 * built by Malm's Kubernetes environment.
 */
export const childPodSpec = (input: ChildPodSpecInput) => {
  const pids = '192';
  return {
    nodeSelector: { 'malm.io/child-pids': pids },
    tolerations: [
      { key: 'malm.io/child-pids', operator: 'Equal', value: pids, effect: 'NoSchedule' },
    ],
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    serviceAccountName: input.name,
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 2000,
      runAsGroup: 2000,
      fsGroup: 2000,
      fsGroupChangePolicy: 'OnRootMismatch',
      seccompProfile: { type: 'RuntimeDefault' },
    },
    containers: [childPodContainer(input)],
    volumes: childPodVolumes(),
  };
};

/** The egress rules an online child admits; the policy read-back must match them exactly. */
export const childPolicyEgress = (egress: { cidr: string; port: number }[] | undefined) =>
  (egress ?? []).map(({ cidr, port }) => ({
    to: [{ ipBlock: { cidr } }],
    ports: [{ protocol: 'TCP' as const, port }],
  }));

/**
 * One policy per online child: only the configured kube API endpoints, and
 * ingress always denied. It is created and read back before the pod exists.
 */
export const childNetworkPolicy = (input: {
  namespace: string;
  name: string;
  intent: string;
  egress?: { cidr: string; port: number }[] | undefined;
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
    egress: childPolicyEgress(input.egress),
  },
});
