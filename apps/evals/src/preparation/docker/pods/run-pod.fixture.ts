import { canonicalJson, toJsonValue } from '@malm/contracts';
import { preparationPodHelperPath } from './pod-spec.ts';
import {
  computeImage,
  create,
  coordinatorName,
  coordinatorUid,
  helperEnvironment,
  image,
  namespace,
  operation,
  podName,
  type Preparation,
} from './run.fixture.ts';

export type ExactPodInput = {
  network: 'none' | 'networked';
  runAsUser: number;
  runAsGroup: number;
  fsGroup: number;
  arch?: string;
  entrypoint?: string;
  args?: string[];
  workdir?: string;
  environment?: Record<string, string>;
};

const metrics = { cpu: '1000m', memory: '2560Mi' };
const helperMetrics = { cpu: '50m', memory: '64Mi' };
const writablePaths = [
  { name: 'tmp', mountPath: '/tmp' },
  { name: 'home-malm', mountPath: '/home/malm' },
  { name: 'workspace', mountPath: '/workspace' },
  { name: 'logs-agent', mountPath: '/logs/agent' },
];

const podMetadata = (preparation: Preparation, network: ExactPodInput['network']) => ({
  namespace,
  name: podName,
  ownerReferences: [
    {
      apiVersion: 'v1',
      kind: 'Pod',
      name: coordinatorName,
      uid: coordinatorUid,
      controller: false,
      blockOwnerDeletion: false,
    },
  ],
  labels: {
    'malm.io/preparation': 'run',
    'malm.io/preparation-intent': operation,
    'malm.io/preparation-network': network,
  },
  annotations: {
    'malm.io/preparation-owner': canonicalJson(toJsonValue(preparation)).hash,
    'malm.io/preparation-create': create,
  },
});

const helperContainer = () => ({
  name: 'helper',
  image: computeImage,
  command: ['/bin/cp', '/usr/local/bin/malm-run-helper', preparationPodHelperPath],
  resources: { requests: helperMetrics, limits: helperMetrics },
  securityContext: {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ['ALL'] },
  },
  volumeMounts: [{ name: 'helper', mountPath: '/helper' }],
});

const runContainer = (input: ExactPodInput) => ({
  name: 'run',
  image,
  ...(input.entrypoint
    ? {
        command: [
          preparationPodHelperPath,
          '--cap',
          String(1024 ** 2),
          '--env',
          helperEnvironment(input.environment),
          '--',
          input.entrypoint,
        ],
        ...(input.args?.length ? { args: input.args } : {}),
      }
    : {
        args: [
          preparationPodHelperPath,
          '--cap',
          String(1024 ** 2),
          '--env',
          helperEnvironment(input.environment),
          '--',
          ...(input.args ?? []),
        ],
      }),
  ...(input.workdir ? { workingDir: input.workdir } : {}),
  resources: { requests: metrics, limits: metrics },
  securityContext: {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ['ALL'] },
  },
  volumeMounts: [{ name: 'helper', mountPath: '/helper', readOnly: true }, ...writablePaths],
});

const podSpec = (input: ExactPodInput) => ({
  automountServiceAccountToken: false,
  enableServiceLinks: false,
  restartPolicy: 'Never',
  terminationGracePeriodSeconds: 5,
  activeDeadlineSeconds: 1230,
  ...(input.arch ? { nodeSelector: { 'kubernetes.io/arch': input.arch } } : {}),
  securityContext: {
    runAsNonRoot: true,
    fsGroup: input.fsGroup,
    runAsUser: input.runAsUser,
    runAsGroup: input.runAsGroup,
    fsGroupChangePolicy: 'OnRootMismatch',
    seccompProfile: { type: 'RuntimeDefault' },
  },
  initContainers: [helperContainer()],
  containers: [runContainer(input)],
  volumes: [
    { name: 'helper', emptyDir: {} },
    ...writablePaths.map(({ name: volume }) => ({ name: volume, emptyDir: {} })),
  ],
});

export const exactPod = (preparation: Preparation, input: ExactPodInput) => ({
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: podMetadata(preparation, input.network),
  spec: podSpec(input),
});
