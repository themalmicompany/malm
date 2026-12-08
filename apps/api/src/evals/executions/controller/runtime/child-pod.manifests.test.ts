import { expect, test } from 'vitest';
import {
  config,
  directory,
  image,
  intentId,
  labels,
  name,
  namespace,
  policy,
} from './child-pod.fixture.ts';
import {
  childEntryPids,
  childEntryProfile,
  childNetworkPolicy,
  childPodSpec,
} from './child-pod.ts';

test('the child pod spec keeps exact limits, no token and the 192-pid pool', () => {
  expect(childPodSpec({ image, directory, diskMiB: 128 })).toStrictEqual({
    nodeSelector: { 'malm.io/child-pids': '192' },
    tolerations: [
      { key: 'malm.io/child-pids', operator: 'Equal', value: '192', effect: 'NoSchedule' },
    ],
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    serviceAccountName: 'default',
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 2000,
      runAsGroup: 2000,
      fsGroup: 2000,
      fsGroupChangePolicy: 'OnRootMismatch',
      seccompProfile: { type: 'RuntimeDefault' },
    },
    containers: [
      {
        name: 'runtime',
        image,
        command: ['/usr/bin/tini', '-g', '--', '/usr/bin/sleep', 'infinity'],
        resources: {
          requests: { cpu: '500m', memory: '768Mi' },
          limits: { cpu: '500m', memory: '768Mi' },
        },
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
          { name: 'MALM_HOME', value: directory },
          { name: 'HOME', value: directory },
          { name: 'PATH', value: '/usr/local/bin:/usr/bin:/bin' },
        ],
        volumeMounts: [
          { name: 'workspace', mountPath: directory },
          { name: 'scratch', mountPath: '/tmp' },
        ],
      },
    ],
    volumes: [
      { name: 'workspace', emptyDir: { sizeLimit: '144Mi' } },
      { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
    ],
  });
});

test('the inspector pod keeps its own 256 MiB profile and 128-pid pool', () => {
  expect(childPodSpec({ image, directory, diskMiB: 16, profile: 'inspector' })).toStrictEqual({
    nodeSelector: { 'malm.io/child-pids': '128' },
    tolerations: [
      { key: 'malm.io/child-pids', operator: 'Equal', value: '128', effect: 'NoSchedule' },
    ],
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    serviceAccountName: 'default',
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 2000,
      runAsGroup: 2000,
      fsGroup: 2000,
      fsGroupChangePolicy: 'OnRootMismatch',
      seccompProfile: { type: 'RuntimeDefault' },
    },
    containers: [
      {
        name: 'runtime',
        image,
        command: ['/usr/bin/tini', '-g', '--', '/usr/bin/sleep', 'infinity'],
        resources: {
          requests: { cpu: '500m', memory: '256Mi' },
          limits: { cpu: '500m', memory: '256Mi' },
        },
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
          { name: 'MALM_HOME', value: directory },
          { name: 'HOME', value: directory },
          { name: 'PATH', value: '/usr/local/bin:/usr/bin:/bin' },
        ],
        volumeMounts: [
          { name: 'workspace', mountPath: directory },
          { name: 'scratch', mountPath: '/tmp' },
        ],
      },
    ],
    volumes: [
      { name: 'workspace', emptyDir: { sizeLimit: '32Mi' } },
      { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
    ],
  });
});

test('the child network policy denies all traffic to exactly one pod', () => {
  expect(childNetworkPolicy({ namespace, name, intent: intentId })).toStrictEqual({
    ...policy,
    metadata: { name, namespace, labels },
  });
});

test('the inspector policy allows only its pinned IPv4 on TCP 443', () => {
  const address = '93.184.216.34';
  expect(
    childNetworkPolicy({ namespace, name, intent: intentId, profile: 'inspector', address }),
  ).toStrictEqual({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name, namespace, labels },
    spec: {
      podSelector: { matchLabels: { 'malm.io/runtime-name': name, 'malm-runtime': 'child' } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [
        {
          to: [{ ipBlock: { cidr: address + '/32' } }],
          ports: [{ protocol: 'TCP', port: 443 }],
        },
      ],
    },
  });
});

test('the inspector policy refuses a non-IPv4 destination', () => {
  expect(() =>
    childNetworkPolicy({
      namespace,
      name,
      intent: intentId,
      profile: 'inspector',
      address: 'api.linear.app',
    }),
  ).toThrow('Child inspector policy requires its pinned IPv4 destination.');
});

test('analysis, recovering and report kinds share the offline spec; the inspector does not', () => {
  expect(childPodSpec({ image, directory, diskMiB: 384 })).toStrictEqual(
    childPodSpec({
      image,
      directory,
      diskMiB: 384,
      profile: childEntryProfile('controller-analysis-prepare.js'),
    }),
  );
  expect(childEntryProfile('controller-analysis-prepare.js')).toBe('offline');
  expect(childEntryProfile('controller-grade.js')).toBe('offline');
  expect(childEntryProfile('controller-judge.js')).toBe('online');
  expect(childEntryProfile('controller-judge.js', true)).toBe('offline');
  expect(childEntryProfile('controller-analysis.js')).toBe('online');
  expect(childEntryProfile('controller-analysis.js', true)).toBe('offline');
  expect(childEntryProfile('linear-inspector.js')).toBe('inspector');
  expect(childEntryPids('controller-analysis-prepare.js')).toBe(192);
  expect(childEntryPids('controller-analysis.js')).toBe(192);
  expect(childEntryPids('controller-judge.js')).toBe(192);
  expect(childEntryPids('linear-inspector.js')).toBe(128);
});

test('the online child pod holds one projected token from its own ServiceAccount', () => {
  const spec = childPodSpec({
    image,
    name,
    directory,
    diskMiB: 128,
    profile: 'online',
  });
  expect(spec).toStrictEqual({
    nodeSelector: { 'malm.io/child-pids': '192' },
    tolerations: [
      { key: 'malm.io/child-pids', operator: 'Equal', value: '192', effect: 'NoSchedule' },
    ],
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    serviceAccountName: name,
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 2000,
      runAsGroup: 2000,
      fsGroup: 2000,
      fsGroupChangePolicy: 'OnRootMismatch',
      seccompProfile: { type: 'RuntimeDefault' },
    },
    containers: [
      {
        name: 'runtime',
        image,
        command: ['/usr/bin/tini', '-g', '--', '/usr/bin/sleep', 'infinity'],
        resources: {
          requests: { cpu: '500m', memory: '768Mi' },
          limits: { cpu: '500m', memory: '768Mi' },
        },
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
          { name: 'MALM_HOME', value: directory },
          { name: 'HOME', value: directory },
          { name: 'PATH', value: '/usr/local/bin:/usr/bin:/bin' },
        ],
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
      { name: 'workspace', emptyDir: { sizeLimit: '144Mi' } },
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
  });
});

/** Only a size-bounded workspace, scratch, or the child's own projected token. */
const expectOwnVolumes = (volumes: ReturnType<typeof childPodSpec>['volumes']) => {
  for (const volume of volumes) {
    expect('emptyDir' in volume || 'projected' in volume).toBe(true);
    if ('projected' in volume) {
      expect(JSON.stringify(volume.projected.sources)).toContain('serviceAccountToken');
    }
  }
};

test('no child pod carries the controller or shared child credential', () => {
  const specs = [
    childPodSpec({ image, directory, diskMiB: 128 }),
    childPodSpec({ image, directory, diskMiB: 16, profile: 'inspector' }),
    childPodSpec({ image, name, directory, diskMiB: 128, profile: 'online' }),
  ];
  const shared = [
    '/private/child-kubeconfig',
    '/var/lib/malm-controller/kubeconfig/child.kubeconfig',
    '/var/run/secrets/malm-child/token',
    config.CONTROLLER_CHILD_KUBECONFIG,
    config.CONTROLLER_KUBECONFIG,
  ].filter((value): value is string => Boolean(value));
  for (const spec of specs) {
    const encoded = JSON.stringify(spec);
    for (const value of shared) {
      expect(encoded).not.toContain(value);
    }
    expect(encoded).not.toContain('hostPath');
    expect(encoded).not.toContain('KUBECONFIG');
    expect(encoded).not.toContain('"CONTROLLER_');
    expectOwnVolumes(spec.volumes);
    const container = spec.containers[0];
    expect(container).toBeDefined();
    for (const entry of container?.env ?? []) {
      expect(entry.name.startsWith('CONTROLLER_')).toBe(false);
    }
  }
});

test('only the online child pod carries a projected child token', () => {
  const offline = childPodSpec({ image, name, directory, diskMiB: 128, profile: 'offline' });
  const inspector = childPodSpec({ image, name, directory, diskMiB: 128, profile: 'inspector' });
  const online = childPodSpec({ image, name, directory, diskMiB: 128, profile: 'online' });

  for (const spec of [offline, inspector]) {
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(spec.serviceAccountName).toBe('default');
    expect(spec.volumes.some((volume) => 'projected' in volume)).toBe(false);
    expect(JSON.stringify(spec)).not.toContain('serviceAccountToken');
  }
  expect(online.automountServiceAccountToken).toBe(false);
  expect(online.serviceAccountName).toBe(name);
  const projected = online.volumes.filter((volume) => 'projected' in volume);
  expect(projected).toHaveLength(1);
  expect(projected[0]).toStrictEqual({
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
  });
  // The token projection appears on exactly one child profile, in one volume.
  expect(JSON.stringify(online)).not.toContain('CONTROLLER_');
});
