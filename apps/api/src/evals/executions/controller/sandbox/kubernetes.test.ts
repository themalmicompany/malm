import { expect, test } from 'vitest';
import type { Sandbox } from '@malm/eval-contracts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandbox,
  kubernetesSandboxRecord,
  podOf,
} from './kubernetes.ts';

const intentId = '60000000-0000-4000-8000-000000000001';
const where = { namespace: 'malm-trials', name: 'trial-' + 'a'.repeat(32) };
const uid = '60000000-0000-4000-8000-000000000002';
const disk = {
  disk_uid: '60000000-0000-4000-8000-000000000003',
  volume_uid: '60000000-0000-4000-8000-000000000004',
  volume_name: 'pv-trial',
};
const node = { node_name: 'node-1', node_uid: '60000000-0000-4000-8000-000000000005' };
const unplaced = { ...where, uid, ...disk };
const pod = { ...unplaced, ...node };
const sandbox = kubernetesSandboxRecord(pod, intentId);
const observedAt = new Date().toISOString();
const stop = kubernetesProofRecord({
  identity: pod,
  node_runtime_absent: true,
  observed_at: observedAt,
});
const absence = kubernetesProofRecord({
  placement: 'absent',
  identity: unplaced,
  workspace_absent: true,
  observed_at: observedAt,
});
const release = kubernetesProofRecord({
  identity: pod,
  acknowledgement_sha256: 'b'.repeat(64),
  workspace_absent: true,
  observed_at: observedAt,
});

test('stores the pod UID as the id and reads the same pod back', () => {
  expect(sandbox).toStrictEqual({
    kind: 'kubernetes',
    id: pod.uid,
    labels: { 'malm.io/intent': intentId },
    detail: {
      namespace: pod.namespace,
      name: pod.name,
      disk_uid: pod.disk_uid,
      volume_uid: pod.volume_uid,
      volume_name: pod.volume_name,
      node_name: pod.node_name,
      node_uid: pod.node_uid,
    },
  });
  expect(podOf(sandbox)).toStrictEqual(pod);
  expect(kubernetesSandbox.stopped(stop, sandbox)).toBe(true);
  expect(kubernetesSandbox.released(release, sandbox, 'b'.repeat(64))).toBe(true);
  expect(kubernetesSandbox.released(release, sandbox, 'c'.repeat(64))).toBe(false);
  expect(kubernetesSandbox.absent(absence, kubernetesSandboxRecord(unplaced, intentId))).toBe(true);
});

const malformed: [string, Sandbox][] = [
  ['another kind', { ...sandbox, kind: 'e2b' }],
  ['a detail missing its disk', { ...sandbox, detail: { ...where, ...node } }],
  [
    'a node name without its UID',
    { ...sandbox, detail: { ...where, ...disk, node_name: 'node-1' } },
  ],
  ['a detail that shadows the id', { ...sandbox, detail: { ...where, ...disk, ...node, uid } }],
  ['a detail that is not an object', { ...sandbox, detail: 'pod' }],
];

test.each(malformed)('rejects %s instead of treating it as stopped or released', (_, record) => {
  const invalid = { name: 'ControllerOperationError', code: 'SANDBOX_RECORD_INVALID' };
  expect(() => kubernetesSandbox.stopped(stop, record)).toThrow(expect.objectContaining(invalid));
  expect(() => kubernetesSandbox.released(release, record, 'b'.repeat(64))).toThrow(
    expect.objectContaining(invalid),
  );
  expect(() => kubernetesSandbox.absent(absence, record)).toThrow(expect.objectContaining(invalid));
  expect(() => kubernetesSandbox.placed(record)).toThrow(expect.objectContaining(invalid));
});

test('rejects a proof of another kind or shape', () => {
  const invalid = { code: 'SANDBOX_RECORD_INVALID' };
  expect(() => kubernetesSandbox.stopped({ ...stop, kind: 'e2b' }, sandbox)).toThrow(
    expect.objectContaining(invalid),
  );
  expect(() =>
    kubernetesSandbox.released({ ...release, detail: { workspace_absent: true } }, sandbox, null),
  ).toThrow(expect.objectContaining(invalid));
  expect(() => kubernetesSandbox.released(release, sandbox, null)).toThrow(
    expect.objectContaining(invalid),
  );
  expect(() => kubernetesSandbox.released(absence, sandbox, 'b'.repeat(64))).toThrow(
    expect.objectContaining(invalid),
  );
});

test('rejects a launch intent of another kind or shape', () => {
  const intent = kubernetesIntentRecord({
    protocol: 'kubernetes_attempt_v1',
    intent_id: intentId,
    pod_name: where.name,
    namespace: where.namespace,
    image: 'registry.example/trial@sha256:' + 'c'.repeat(64),
    artifact_sha256: 'd'.repeat(64),
    pod_spec_sha256: 'e'.repeat(64),
    created_at: observedAt,
  });
  const invalid = { code: 'SANDBOX_RECORD_INVALID' };
  expect(kubernetesSandbox.artifact(intent)).toBe('d'.repeat(64));
  expect(kubernetesSandbox.names(intent, sandbox)).toBe(true);
  expect(() => kubernetesSandbox.artifact({ ...intent, kind: 'e2b' })).toThrow(
    expect.objectContaining(invalid),
  );
  expect(() =>
    kubernetesSandbox.names({ ...intent, spec: { namespace: where.namespace } }, sandbox),
  ).toThrow(expect.objectContaining(invalid));
});
