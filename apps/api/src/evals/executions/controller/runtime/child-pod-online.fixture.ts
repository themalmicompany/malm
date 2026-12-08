import { prepareChildPod } from './child-pod.ts';
import { host } from './child-pod-host.fixture.ts';
import {
  config,
  currentPolicy,
  directory,
  image,
  kubectl,
  name,
  node,
  observedAccess,
  observedPod,
  reviewer,
  reviewerNode,
  unit,
} from './child-pod.fixture.ts';

export const deletedKind = (line: string) =>
  line.includes('/pods/')
    ? 'pod'
    : line.includes('/networkpolicies/')
      ? 'networkpolicy'
      : line.includes('/serviceaccounts/')
        ? 'serviceaccount'
        : line.includes('/clusterrolebindings/')
          ? 'clusterrolebinding'
          : line.includes('/clusterroles/')
            ? 'clusterrole'
            : line.includes('/rolebindings/')
              ? 'rolebinding'
              : line.includes('/roles/')
                ? 'role'
                : undefined;
export const kindOf = (line: string) =>
  (
    [
      'serviceaccount',
      'clusterrolebinding',
      'clusterrole',
      'rolebinding',
      'role',
      'networkpolicy',
      'pod',
    ] as const
  ).find((kind) => line.includes('get ' + kind + ' '));

export const observedOnlinePolicy = () => ({
  ...currentPolicy(),
  spec: {
    ...currentPolicy().spec,
    egress: [
      {
        to: [{ ipBlock: { cidr: '172.18.0.0/16' } }],
        ports: [{ protocol: 'TCP', port: 6443 }],
      },
    ],
  },
});

/** The read-back an owned-kubectl double serves for one kind. */
const ownedKindValue = (
  kind: string,
  pod: () => unknown,
  options: { role?: (value: unknown) => unknown; policy?: () => unknown },
) => {
  const value =
    kind === 'pod'
      ? pod()
      : kind === 'networkpolicy'
        ? (options.policy ?? currentPolicy)()
        : observedAccess('get ' + kind + ' ' + name);
  return kind === 'role' && options.role ? options.role(value) : value;
};

/** A kubectl double that honours UID-precondition deletes and reports each kind gone. */
export const mockOwnedKubectl = (
  pod: () => unknown = observedPod,
  options: { role?: (value: unknown) => unknown; policy?: () => unknown } = {},
) => {
  const deleted = new Set<string>();
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('proxy/configz')) {
      return kubectl({ kubeletconfig: { podPidsLimit: 192 } });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    const kind = kindOf(line);
    if (line.includes('delete')) {
      const removed = deletedKind(line);
      if (removed) {
        deleted.add(removed);
      }
      return Promise.resolve({ stdout: '' });
    }
    if (!kind) {
      return Promise.resolve({ stdout: '' });
    }
    if (deleted.has(kind)) {
      return Promise.resolve({ stdout: '' });
    }
    return kubectl(ownedKindValue(kind, pod, options));
  });
};

export const prepareOnline = (signal: AbortSignal = new AbortController().signal) =>
  prepareChildPod(
    config,
    {
      unit,
      entry: 'controller-judge.js',
      profile: 'online',
      reviewer: { name: reviewer, node: reviewerNode },
      directory,
      diskMiB: 1024,
      egress: [{ cidr: '172.18.0.0/16', port: 6443 }],
    },
    signal,
  );

export const observedOnlinePod = () =>
  observedPod({
    spec: {
      ...observedPod().spec,
      serviceAccountName: name,
      containers: [
        {
          name: 'runtime',
          image,
          volumeMounts: [
            { name: 'workspace', mountPath: directory },
            { name: 'scratch', mountPath: '/tmp' },
            {
              name: 'api-access',
              mountPath: '/var/run/secrets/kubernetes.io/serviceaccount',
              readOnly: true,
            },
          ],
        },
      ],
      volumes: [
        { name: 'workspace', emptyDir: { sizeLimit: '1040Mi' } },
        { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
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
      ],
    },
  });
