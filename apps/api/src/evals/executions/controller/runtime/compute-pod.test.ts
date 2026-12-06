import { expect, test } from 'vitest';
import { computePodSpec } from './compute-pod.ts';

const image = 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64);
const name = 'runtime-' + 'a'.repeat(32);
const captureNode = 'node-compute-a';

const matchingToleration = {
  key: 'malm.io/child-pids',
  operator: 'Equal',
  value: '192',
  effect: 'NoSchedule',
};

test('a compute pod spec carries no toleration unless it is a local install', () => {
  const hosted = computePodSpec(name, image);

  expect('tolerations' in hosted).toBe(false);
  expect(hosted.nodeSelector).toStrictEqual({
    'malm.io/compute': 'true',
    'malm.io/trial-profile': 'split-v1',
  });
});

test('a local-install compute pod adds exactly the matching child-pids toleration', () => {
  const spec = computePodSpec(name, image, undefined, true);

  expect(spec.tolerations).toStrictEqual([matchingToleration]);
  expect(spec.nodeSelector).toStrictEqual({
    'malm.io/compute': 'true',
    'malm.io/trial-profile': 'split-v1',
  });
  expect(spec.serviceAccountName).toBe(name);
});

test('a capture pod spec pins its hostname and keeps its token and PVC boundaries', () => {
  const spec = computePodSpec(name, image, captureNode);

  expect(spec.nodeSelector).toStrictEqual({
    'malm.io/compute': 'true',
    'malm.io/trial-profile': 'split-v1',
    'kubernetes.io/hostname': captureNode,
  });
  expect(spec.serviceAccountName).toBeUndefined();
  expect(spec.volumes).toHaveLength(2);
  expect(spec.volumes).toStrictEqual([
    { name: 'workspace', persistentVolumeClaim: { claimName: name } },
    { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
  ]);
  expect(spec.containers[0]?.volumeMounts).toStrictEqual([
    { name: 'workspace', mountPath: '/var/lib/malm-runtime' },
    { name: 'scratch', mountPath: '/tmp' },
  ]);
});

test('a local-install capture pod adds the toleration and keeps its hostname pin', () => {
  const spec = computePodSpec(name, image, captureNode, true);

  expect(spec.tolerations).toStrictEqual([matchingToleration]);
  expect(spec.nodeSelector).toStrictEqual({
    'malm.io/compute': 'true',
    'malm.io/trial-profile': 'split-v1',
    'kubernetes.io/hostname': captureNode,
  });
  expect(spec.serviceAccountName).toBeUndefined();
  expect(spec.volumes).toHaveLength(2);
});
