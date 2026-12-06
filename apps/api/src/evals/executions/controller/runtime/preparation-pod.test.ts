import { expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { preparationPodManifest, preparationPodName } from './child-pod.ts';

const unit = 'malm-preparation-' + 'c'.repeat(32);
const image = 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64);
const registryHost = 'registry.example:5000';
const directory = '/var/lib/malm/work/orgs/scope/executions/execution';
const preparationId = 'c'.repeat(32);

test('a preparation pod manifest carries only the static coordinator boundary', () => {
  const name = preparationPodName(unit);
  const intent = randomUUID();
  expect(
    preparationPodManifest({
      image,
      namespace: 'malm-preparation',
      name,
      intent,
      serviceAccountName: 'malm-preparation-coordinator',
      directory,
      diskMiB: 8192,
      cpuMillis: 1750,
      memoryMiB: 1536,
      registryHost,
      preparationId,
    }),
  ).toStrictEqual({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      namespace: 'malm-preparation',
      name,
      labels: {
        'malm.io/runtime-intent': intent,
        'malm.io/runtime-name': name,
        'app.kubernetes.io/component': 'preparation-coordinator',
        'malm.io/preparation-id': preparationId,
      },
    },
    spec: {
      nodeSelector: { 'malm.io/child-pids': '128' },
      tolerations: [
        { key: 'malm.io/child-pids', operator: 'Equal', value: '128', effect: 'NoSchedule' },
      ],
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      serviceAccountName: 'malm-preparation-coordinator',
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
            requests: { cpu: '1750m', memory: '1536Mi', 'ephemeral-storage': '8192Mi' },
            limits: { cpu: '1750m', memory: '1536Mi', 'ephemeral-storage': '8192Mi' },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
          env: [
            { name: 'MALM_CHILD_POD', value: '1' },
            { name: 'MALM_PREPARATION_CONTAINER_RUNNER', value: 'pod' },
            { name: 'MALM_PREPARATION_COMPUTE_IMAGE', value: image },
            { name: 'MALM_PREPARATION_REGISTRY_HOST', value: registryHost },
            {
              name: 'MALM_RUNTIME_POD_UID',
              valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } },
            },
            {
              name: 'MALM_RUNTIME_POD_NAME',
              valueFrom: { fieldRef: { fieldPath: 'metadata.name' } },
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
              name: 'coordinator-token',
              mountPath: '/var/run/secrets/kubernetes.io/serviceaccount',
              readOnly: true,
            },
          ],
        },
      ],
      volumes: [
        { name: 'workspace', emptyDir: { sizeLimit: '8192Mi' } },
        { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
        {
          name: 'coordinator-token',
          projected: {
            defaultMode: 0o440,
            sources: [{ serviceAccountToken: { path: 'token', expirationSeconds: 3600 } }],
          },
        },
      ],
    },
  });
  const manifest = JSON.stringify(
    preparationPodManifest({
      image,
      namespace: 'malm-preparation',
      name,
      intent,
      serviceAccountName: 'malm-preparation-coordinator',
      directory,
      diskMiB: 8192,
      cpuMillis: 1750,
      memoryMiB: 1536,
      registryHost,
      preparationId,
    }),
  );
  expect(manifest).not.toContain('"secret"');
  expect(manifest).not.toContain('NetworkPolicy');
  expect(manifest).not.toContain('"kind":"ServiceAccount"');
  expect(manifest).not.toContain('RoleBinding');
});
