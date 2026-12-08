import type { ExecutionControllerConfig } from '../config.schema.ts';
import { childServiceAccountMount } from './child-pod-manifests.ts';

export type PreparationPodBudget = { cpuMillis: number; memoryMiB: number; diskMiB: number };

export const preparationPodResources = (budget: PreparationPodBudget) => {
  const grant = {
    cpu: `${String(budget.cpuMillis)}m`,
    memory: `${String(budget.memoryMiB)}Mi`,
    'ephemeral-storage': `${String(budget.diskMiB)}Mi`,
  };
  return { requests: grant, limits: grant };
};

type PreparationPodInput = PreparationPodBudget & {
  image: string;
  namespace: string;
  name: string;
  intent: string;
  serviceAccountName: string;
  directory: string;
  registryHost: string;
  preparationId: string;
};

const preparationPodContainer = (input: PreparationPodInput) => ({
  name: 'runtime',
  image: input.image,
  command: ['/usr/bin/tini', '-g', '--', '/usr/bin/sleep', 'infinity'],
  resources: preparationPodResources(input),
  securityContext: {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ['ALL'] },
  },
  env: [
    { name: 'MALM_CHILD_POD', value: '1' },
    { name: 'MALM_PREPARATION_CONTAINER_RUNNER', value: 'pod' },
    { name: 'MALM_PREPARATION_COMPUTE_IMAGE', value: input.image },
    { name: 'MALM_PREPARATION_REGISTRY_HOST', value: input.registryHost },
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
    { name: 'MALM_HOME', value: input.directory },
    { name: 'HOME', value: input.directory },
    { name: 'PATH', value: '/usr/local/bin:/usr/bin:/bin' },
  ],
  volumeMounts: [
    { name: 'workspace', mountPath: input.directory },
    { name: 'scratch', mountPath: '/tmp' },
    { name: 'coordinator-token', mountPath: childServiceAccountMount, readOnly: true },
  ],
});

/**
 * The preparation coordinator is a restricted, credential-free pod. It uses the
 * static chart identity and NetworkPolicy, mounts only its own projected token,
 * and uses the preparation grant with the existing 128-pid placement.
 */
export const preparationPodManifest = (input: PreparationPodInput) => ({
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: {
    namespace: input.namespace,
    name: input.name,
    labels: {
      'malm.io/runtime-intent': input.intent,
      'malm.io/runtime-name': input.name,
      'app.kubernetes.io/component': 'preparation-coordinator',
      'malm.io/preparation-id': input.preparationId,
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
    serviceAccountName: input.serviceAccountName,
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 2000,
      runAsGroup: 2000,
      fsGroup: 2000,
      fsGroupChangePolicy: 'OnRootMismatch',
      seccompProfile: { type: 'RuntimeDefault' },
    },
    containers: [preparationPodContainer(input)],
    volumes: [
      {
        name: 'workspace',
        emptyDir: { sizeLimit: preparationPodResources(input).limits['ephemeral-storage'] },
      },
      { name: 'scratch', emptyDir: { sizeLimit: String(Math.min(input.diskMiB, 128)) + 'Mi' } },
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

/**
 * One builder per preparation: the rootless BuildKit pod. It has no Secret and
 * no ServiceAccount token; the controller reaches its daemon over the private
 * Unix socket below, never over the network, so it needs no pod ingress.
 */
const preparationBuilderAddress = 'unix:///home/user/.local/share/buildkit/malm.sock';

type PreparationBuilderPodInput = PreparationPodBudget & {
  image: string;
  preparationId: string;
  intent: string;
  name: string;
  namespace: string;
  serviceAccountName: string;
  apparmor: ExecutionControllerConfig['CONTROLLER_TRIAL_APPARMOR'];
};

const preparationBuilderContainer = (input: PreparationBuilderPodInput) => ({
  name: 'buildkitd',
  image: input.image,
  // The rootless image entrypoint is `rootlesskit buildkitd`, so these
  // are buildkitd's own flags (BuildKit v0.34.2 docs/rootless.md).
  // The socket lives in the daemon's state volume, outside all build contexts.
  args: ['--oci-worker-no-process-sandbox', '--addr', preparationBuilderAddress],
  env: [
    {
      name: 'MALM_RUNTIME_POD_UID',
      valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } },
    },
    {
      name: 'MALM_PREPARATION_BUILDER_ADDRESS',
      value: preparationBuilderAddress,
    },
  ],
  readinessProbe: {
    exec: {
      command: ['/usr/bin/buildctl', '--addr', preparationBuilderAddress, 'debug', 'workers'],
    },
    initialDelaySeconds: 5,
    periodSeconds: 10,
    timeoutSeconds: 5,
  },
  resources: preparationPodResources(input),
  volumeMounts: [
    { name: 'buildkit', mountPath: '/home/user/.local/share/buildkit' },
    { name: 'workspace', mountPath: '/builder' },
  ],
});

export const preparationBuilderPodManifest = (input: PreparationBuilderPodInput) => {
  const storage = preparationPodResources(input).limits['ephemeral-storage'];
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      namespace: input.namespace,
      name: input.name,
      labels: {
        'malm.io/runtime-intent': input.intent,
        'malm.io/runtime-name': input.name,
        'malm.io/preparation-id': input.preparationId,
        'app.kubernetes.io/component': 'preparation-builder',
      },
    },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      terminationGracePeriodSeconds: 5,
      serviceAccountName: input.serviceAccountName,
      // Rootless BuildKit cannot pass baseline or restricted: rootlesskit needs
      // user namespaces and mount, and `--oci-worker-no-process-sandbox` is
      // Kubernetes' documented substitute for an unmasked /proc. No
      // capabilities are dropped and privilege escalation is left as the image
      // defines it: newuidmap carries file capabilities from the image, and the
      // builder holds no secret such a boundary could reach.
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: 'Unconfined' },
        // Unconfined plus userns: Ubuntu denies unconfined processes user namespaces,
        // which rootlesskit needs. `malm server up` loads it with the trial profiles.
        appArmorProfile:
          input.apparmor === 'required'
            ? { type: 'Localhost', localhostProfile: 'malm-buildkit-userns-v1' }
            : { type: 'Unconfined' },
      },
      containers: [preparationBuilderContainer(input)],
      // Private ephemeral state and the builder's workspace.
      volumes: [
        { name: 'buildkit', emptyDir: { sizeLimit: storage } },
        { name: 'workspace', emptyDir: { sizeLimit: storage } },
      ],
    },
  };
};
