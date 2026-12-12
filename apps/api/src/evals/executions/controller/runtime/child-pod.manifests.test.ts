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

test('the online child policy admits only its kube API egress for exactly one pod', () => {
  const egress = [{ cidr: '172.18.0.0/16', port: 6443 }];
  expect(childNetworkPolicy({ namespace, name, intent: intentId, egress })).toStrictEqual({
    ...policy,
    metadata: { name, namespace, labels },
    spec: {
      ...policy.spec,
      egress: [
        { to: [{ ipBlock: { cidr: '172.18.0.0/16' } }], ports: [{ protocol: 'TCP', port: 6443 }] },
      ],
    },
  });
});

test('analysis, recovering and report kinds share the offline profile; the inspector does not', () => {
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
  const spec = childPodSpec({ image, name, directory });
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

test('the online child pod carries no controller or shared child credential', () => {
  const specs = [childPodSpec({ image, name, directory })];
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
