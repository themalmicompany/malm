import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ControllerScope } from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { computeName } from './compute-placement.ts';

export const artifact = 'a'.repeat(64);
export const image = 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64);
export const driftedImage = 'registry.example/malm/eval/compute@sha256:' + 'c'.repeat(64);
export const namespace = 'malm-rehearsal';
// The controller bounds its state path for Unix sockets, so tmpdir() is too long on macOS.
export const stateDirectory = mkdtempSync('/tmp/malm-246-');
export const scope: ControllerScope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  execution_id: '20000000-0000-4000-8000-000000000001',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
  request_id: '30000000-0000-4000-8000-000000000001',
  controller_id: '40000000-0000-4000-8000-000000000001',
  controller_epoch: 1,
};
export const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: stateDirectory,
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: artifact,
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_CHILD_HOME: '/private/home',
  CONTROLLER_REHEARSAL: '1',
  CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
  CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
  CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
});
export const name = computeName(config, scope);
export const journal = join(stateDirectory, 'compute', name);
export const placementIntent = randomUUID();
export const podUid = randomUUID();
export const claimUid = randomUUID();
export const volumeUid = randomUUID();
export const nodeUid = randomUUID();
export const serviceAccountUid = randomUUID();
export const policyUid = randomUUID();
export const volumeName = 'pv-malm-trial-disk';
export const nodeName = 'node-compute-a';
export const workspaceMount = { name: 'workspace', mountPath: '/var/lib/malm-runtime' };

export const podCall = ['-n', namespace, 'get', 'pod', name, '-o', 'json'];
export const claimCall = ['-n', namespace, 'get', 'pvc', name, '-o', 'json'];
export const volumeCall = ['get', 'pv', volumeName, '-o', 'json'];
export const nodeCall = ['get', 'node', nodeName, '-o', 'json'];

export type PodOverrides = {
  uid?: string;
  name?: string;
  namespace?: string;
  intent?: string;
  deletionTimestamp?: string;
  image?: string;
  serviceAccountName?: string;
  scheduledNode?: string | null;
  volumeMounts?: { name: string; mountPath: string }[];
  claimName?: string;
};
export type ClaimOverrides = { uid?: string; volumeName?: string; phase?: string };
export type ClaimRefOverrides = { uid?: string; name?: string; namespace?: string };
export type VolumeOverrides = { uid?: string; metadataName?: string; claim?: ClaimRefOverrides };
export type NodeOverrides = { name?: string; conditions?: { type: string; status: string }[] };
export type Drift = {
  pod?: PodOverrides;
  claim?: ClaimOverrides;
  volume?: VolumeOverrides;
  node?: NodeOverrides;
};

export const podFixture = (intent: string, overrides: PodOverrides = {}) => {
  const scheduledNode: string | null = nodeName;
  const pod = {
    name,
    namespace,
    uid: podUid,
    intent,
    image,
    serviceAccountName: name,
    scheduledNode,
    volumeMounts: [workspaceMount, { name: 'scratch', mountPath: '/tmp' }],
    claimName: name,
    ...overrides,
  };
  return {
    metadata: {
      name: pod.name,
      namespace: pod.namespace,
      uid: pod.uid,
      labels: { 'malm.io/runtime-intent': pod.intent },
      ...(pod.deletionTimestamp ? { deletionTimestamp: pod.deletionTimestamp } : {}),
    },
    spec: {
      ...(pod.scheduledNode === null ? {} : { nodeName: pod.scheduledNode }),
      automountServiceAccountToken: false,
      serviceAccountName: pod.serviceAccountName,
      containers: [{ name: 'runtime', image: pod.image, volumeMounts: pod.volumeMounts }],
      volumes: [
        { name: 'workspace', persistentVolumeClaim: { claimName: pod.claimName } },
        { name: 'scratch', emptyDir: {} },
      ],
    },
    status: { containerStatuses: [{ name: 'runtime', ready: true, restartCount: 0 }] },
  };
};
export const claimFixture = (intent: string, overrides: ClaimOverrides = {}) => ({
  metadata: {
    name,
    namespace,
    uid: overrides.uid ?? claimUid,
    labels: { 'malm.io/runtime-intent': intent },
  },
  spec: { storageClassName: 'malm-trial-disk', volumeName: overrides.volumeName ?? volumeName },
  status: { phase: overrides.phase ?? 'Bound' },
});
export const volumeFixture = (overrides: VolumeOverrides = {}) => {
  const volume = { metadataName: volumeName, uid: volumeUid, ...overrides };
  return {
    metadata: { name: volume.metadataName, uid: volume.uid },
    spec: {
      storageClassName: 'malm-trial-disk',
      persistentVolumeReclaimPolicy: 'Retain',
      claimRef: { name, namespace, uid: claimUid, ...overrides.claim },
    },
  };
};
export const nodeFixture = (overrides: NodeOverrides = {}) => ({
  metadata: { name: overrides.name ?? nodeName, uid: nodeUid },
  status: { conditions: overrides.conditions ?? [{ type: 'Ready', status: 'True' }] },
});
