import { mkdir, readdir, rename } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { parseJson } from '@malm/contracts';
import { errorCode } from '@malm/os-compat';
import {
  controllerPreparationPodAbsentHostSchema,
  controllerPreparationPodHostSchema,
} from '@malm/eval-contracts';
import { controllerPreparationPodName } from '../actions/preparation-pod.ts';
import { computeNamespace } from '../config.schema.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import {
  controllerKubectl,
  controllerKubectlArgs,
  controllerKubernetesKubeconfig,
  kubernetesControl,
} from '../control.ts';
import { optionalControllerFact, readControllerFact, saveControllerFact } from '../state.ts';
import { createComputeResource, ownedComputeUid } from './compute-access.ts';
import {
  ChildPodError,
  clusterScopedChildResource,
  createChildAccess,
  deleteOwnedResource,
  releaseChildAccess,
} from './child-access.ts';
import type { ChildResourceKind } from './child-access.ts';
import {
  computeCreatedResourceSchema,
  computeResourceRequestSchema,
  nodeSchema,
  readyNode,
} from './compute.schema.ts';
import {
  childAccessSchema,
  childConfigzSchema,
  childIntentSchema,
  childJournal,
  childResourceAbsentSchema,
  childName,
  childNodePidsRefusedSchema,
  childNodePidsSchema,
  childPlacementSchema,
  childPodObservationSchema,
  childPolicyEgressSchema,
  childPolicyObservationSchema,
  childRetainedSchema,
  childRuntimeIdentitySchema,
  childStopProofSchema,
  childUnitSchema,
  preparationBuilderIntentSchema,
  preparationBuilderPodObservationSchema,
  preparationBuilderSchema,
  preparationIdSchema,
  preparationPodIntentSchema,
  preparationPodObservationSchema,
  preparationPodPlacementSchema,
  preparationPodUnitSchema,
  resourceCreateObservationSchema,
} from './child.schema.ts';
import type { ChildPidsLimit, ChildRuntimeIdentity } from './child.schema.ts';

export { ChildPodError } from './child-access.ts';

export type ChildEntry =
  | 'controller-report.js'
  | 'controller-grade.js'
  | 'controller-judge.js'
  | 'controller-analysis-prepare.js'
  | 'controller-analysis.js'
  | 'linear-inspector.js'
  | 'controller-prepare.js';

/**
 * The inspector and the preparation coordinator keep their own 128-pid pool.
 * Offline kinds are deny-all; online kinds reach the API server and
 * hold one scoped reviewer grant. Preparation uses the static chart policies.
 */
export type ChildPodProfile = 'preparation' | 'offline' | 'inspector' | 'online';

export const childEntryProfile = (entry: ChildEntry, recovering = false): ChildPodProfile =>
  entry === 'linear-inspector.js'
    ? 'inspector'
    : entry === 'controller-prepare.js'
      ? 'preparation'
      : (entry === 'controller-judge.js' || entry === 'controller-analysis.js') && !recovering
        ? 'online'
        : 'offline';

export const childEntryPids = (entry: ChildEntry): ChildPidsLimit =>
  entry === 'linear-inspector.js' || entry === 'controller-prepare.js' ? 128 : 192;

export type ChildPodStop = ChildRuntimeIdentity & { journal: string };

export type ChildPod = ChildPodStop & {
  unit: string;
  entry: ChildEntry;
  intent_id: string;
  directory: string;
};

/**
 * The preparation coordinator has no per-pod policy or access grant: D1's static
 * chart objects are its boundary, and its UID-checked deletion is the stop proof.
 */
export type PreparationPod = {
  unit: string;
  entry: 'controller-prepare.js';
  namespace: string;
  name: string;
  uid: string;
  node_name: string;
  node_uid: string;
  pod_pids_limit: 128;
  intent_id: string;
  journal: string;
  directory: string;
};

export const preparationPodName = (unit: string) =>
  controllerPreparationPodName(preparationPodUnitSchema.parse(unit));

/**
 * The host of the controller's private registry. The coordinator forms runtime
 * image references from it; it is a host, never a credential.
 */
export const preparationPodRegistryHost = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_REGISTRY_ENDPOINT'>,
) => {
  const host = config.CONTROLLER_REGISTRY_ENDPOINT
    ? URL.parse(config.CONTROLLER_REGISTRY_ENDPOINT)?.host
    : undefined;
  if (!host) {
    throw new ChildPodError(
      'PREPARATION_POD_REGISTRY_UNCONFIGURED',
      'Pod-mode preparation requires CONTROLLER_REGISTRY_ENDPOINT for its runtime images.',
    );
  }
  return host;
};

export const preparationJournal = (config: ExecutionControllerConfig, unit: string) =>
  join(config.CONTROLLER_STATE_DIRECTORY, 'children', preparationPodUnitSchema.parse(unit));

/** The preparation's own id: the 32-hex scope hash its coordinator unit carries. */
export const preparationId = (unit: string) =>
  preparationIdSchema.parse(preparationPodUnitSchema.parse(unit).slice('malm-preparation-'.length));

export const preparationBuilderPodName = (id: string) => `builder-${id}`;

/**
 * The builder's own journal, nested inside the preparation's. It records the
 * builder pod exactly like a child does, so recovery can prove it by UID and
 * never adopt a foreign object.
 */
export const preparationBuilderJournal = (config: ExecutionControllerConfig, unit: string) =>
  join(preparationJournal(config, unit), 'builder');

/**
 * The chart renders the builder namespace only with `preparation.pods.enabled`.
 * Pod preparation refuses rather than target a namespace that was not rendered.
 */
export const preparationBuilderNamespace = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_PREPARATION_BUILDER_NAMESPACE'>,
) => {
  const namespace = config.CONTROLLER_PREPARATION_BUILDER_NAMESPACE;
  if (!namespace) {
    throw new ChildPodError(
      'PREPARATION_POD_BUILDER_NAMESPACE_UNCONFIGURED',
      'Pod preparation requires the chart-rendered builder namespace (set preparation.pods.enabled and CONTROLLER_PREPARATION_BUILDER_NAMESPACE).',
    );
  }
  return namespace;
};

/** The builder ServiceAccount is static in the chart, so its name is configured, not derived. */
export const preparationBuilderServiceAccount = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_PREPARATION_BUILDER'>,
) => config.CONTROLLER_PREPARATION_BUILDER;

/**
 * The mirrored `malm/buildkit` reference B2b-1's deploy records in the release's
 * `stage.json` and installs as the controller's environment.
 */
export const preparationBuilderImage = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_PREPARATION_BUILDER_IMAGE'>,
) => {
  const image = config.CONTROLLER_PREPARATION_BUILDER_IMAGE;
  if (!image) {
    throw new ChildPodError(
      'PREPARATION_POD_BUILDER_IMAGE_MISSING',
      'Pod preparation requires the mirrored BuildKit image from the release stage (CONTROLLER_PREPARATION_BUILDER_IMAGE).',
    );
  }
  return image;
};

/**
 * The preparation namespace exists only when the chart rendered the preparation
 * objects (`preparation.pods.enabled`). Never target an unconfigured namespace.
 */
export const preparationPodNamespace = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_PREPARATION_NAMESPACE'>,
) => {
  const namespace = config.CONTROLLER_PREPARATION_NAMESPACE;
  if (!namespace) {
    throw new ChildPodError(
      'PREPARATION_POD_NAMESPACE_UNCONFIGURED',
      'Pod preparation requires the chart-rendered preparation namespace (set preparation.pods.enabled).',
    );
  }
  return namespace;
};

const offlineMetrics = { cpu: '500m', memory: '768Mi' };
const inspectorMetrics = { cpu: '500m', memory: '256Mi' };
const labels = (name: string, intent: string) => ({
  'malm.io/runtime-intent': intent,
  'malm.io/runtime-name': name,
  'malm-runtime': 'child',
});

/** The projected token mount an online child uses for its own scoped reviewer grant. */
const childServiceAccountMount = '/var/run/secrets/kubernetes.io/serviceaccount';

/** The namespace's default ServiceAccount; Kubernetes records it on every pod. */
const childDefaultServiceAccount = 'default';

/**
 * The ServiceAccount the API server records for a child. Offline and inspector
 * children stay tokenless: `automountServiceAccountToken` is false and no
 * projected volume exists. Kubernetes still names the namespace's default
 * account on the stored object, so the intent names it too; an online child
 * uses its own per-child grant instead.
 */
export const childPodServiceAccount = (profile: ChildPodProfile, name?: string) =>
  profile === 'online' ? name : childDefaultServiceAccount;

/**
 * The child pool is a dedicated tainted node set with an exact pod-max-pids.
 * An online child also carries its own ServiceAccount and one projected token;
 * nothing else is mounted from the controller or the shared child identity.
 */
export const childPodSpec = (input: {
  image: string;
  name?: string;
  directory: string;
  diskMiB: number;
  profile?: ChildPodProfile;
}) => {
  const profile = input.profile ?? 'offline';
  const pids = profile === 'inspector' ? '128' : '192';
  const online = profile === 'online';
  if (online && !input.name) {
    throw new ChildPodError(
      'CHILD_POD_ACCESS_MISSING',
      'An online child pod requires its own per-child ServiceAccount name.',
    );
  }
  return {
    nodeSelector: { 'malm.io/child-pids': pids },
    tolerations: [
      { key: 'malm.io/child-pids', operator: 'Equal', value: pids, effect: 'NoSchedule' },
    ],
    restartPolicy: 'Never',
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    serviceAccountName: childPodServiceAccount(profile, input.name),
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
        image: input.image,
        command: ['/usr/bin/tini', '-g', '--', '/usr/bin/sleep', 'infinity'],
        resources: {
          requests: profile === 'inspector' ? inspectorMetrics : offlineMetrics,
          limits: profile === 'inspector' ? inspectorMetrics : offlineMetrics,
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
          { name: 'MALM_HOME', value: input.directory },
          { name: 'HOME', value: input.directory },
          { name: 'PATH', value: '/usr/local/bin:/usr/bin:/bin' },
        ],
        volumeMounts: [
          { name: 'workspace', mountPath: input.directory },
          { name: 'scratch', mountPath: '/tmp' },
          ...(online
            ? [{ name: 'api-access', mountPath: childServiceAccountMount, readOnly: true }]
            : []),
        ],
      },
    ],
    volumes: [
      { name: 'workspace', emptyDir: { sizeLimit: String(input.diskMiB + 16) + 'Mi' } },
      { name: 'scratch', emptyDir: { sizeLimit: '128Mi' } },
      ...(online
        ? [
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
          ]
        : []),
    ],
  };
};

type PreparationPodBudget = { cpuMillis: number; memoryMiB: number; diskMiB: number };

const preparationPodResources = (budget: PreparationPodBudget) => {
  const grant = {
    cpu: `${String(budget.cpuMillis)}m`,
    memory: `${String(budget.memoryMiB)}Mi`,
    'ephemeral-storage': `${String(budget.diskMiB)}Mi`,
  };
  return { requests: grant, limits: grant };
};

/**
 * The preparation coordinator is a restricted, credential-free pod. It uses the
 * static chart identity and NetworkPolicy, mounts only its own projected token,
 * and uses the preparation grant with the existing 128-pid placement.
 */
export const preparationPodManifest = (
  input: PreparationPodBudget & {
    image: string;
    namespace: string;
    name: string;
    intent: string;
    serviceAccountName: string;
    directory: string;
    registryHost: string;
    preparationId: string;
  },
) => {
  const resources = preparationPodResources(input);
  return {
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
      containers: [
        {
          name: 'runtime',
          image: input.image,
          command: ['/usr/bin/tini', '-g', '--', '/usr/bin/sleep', 'infinity'],
          resources,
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
        },
      ],
      volumes: [
        { name: 'workspace', emptyDir: { sizeLimit: resources.limits['ephemeral-storage'] } },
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
  };
};

/**
 * One builder per preparation: the rootless BuildKit pod. It has no Secret and
 * no ServiceAccount token; the controller reaches its daemon over the private
 * Unix socket below, never over the network, so it needs no pod ingress.
 */
const preparationBuilderAddress = 'unix:///home/user/.local/share/buildkit/malm.sock';

export const preparationBuilderPodManifest = (
  input: PreparationPodBudget & {
    image: string;
    preparationId: string;
    intent: string;
    name: string;
    namespace: string;
    serviceAccountName: string;
    apparmor: ExecutionControllerConfig['CONTROLLER_TRIAL_APPARMOR'];
  },
) => {
  const resources = preparationPodResources(input);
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
      containers: [
        {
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
              command: [
                '/usr/bin/buildctl',
                '--addr',
                preparationBuilderAddress,
                'debug',
                'workers',
              ],
            },
            initialDelaySeconds: 5,
            periodSeconds: 10,
            timeoutSeconds: 5,
          },
          resources,
          volumeMounts: [
            { name: 'buildkit', mountPath: '/home/user/.local/share/buildkit' },
            { name: 'workspace', mountPath: '/builder' },
          ],
        },
      ],
      // Private ephemeral state and the builder's workspace.
      volumes: [
        { name: 'buildkit', emptyDir: { sizeLimit: resources.limits['ephemeral-storage'] } },
        { name: 'workspace', emptyDir: { sizeLimit: resources.limits['ephemeral-storage'] } },
      ],
    },
  };
};

export const inspectorEgressRule = (address: string | undefined) => {
  if (!address || isIP(address) !== 4) {
    throw new ChildPodError(
      'CHILD_POD_POLICY_INVALID',
      'Child inspector policy requires its pinned IPv4 destination.',
    );
  }
  return {
    to: [{ ipBlock: { cidr: address + '/32' } }],
    ports: [{ protocol: 'TCP' as const, port: 443 as const }],
  };
};

/**
 * One policy per child: deny all for offline kinds, only the pinned IPv4 on TCP
 * 443 for the inspector, and only the configured kube API endpoints for online
 * kinds. Ingress is always denied. Every variant is created and read back before
 * the pod exists.
 */
export const childNetworkPolicy = (input: {
  namespace: string;
  name: string;
  intent: string;
  profile?: ChildPodProfile;
  address?: string;
  egress?: { cidr: string; port: number }[];
}) => {
  const profile = input.profile ?? 'offline';
  const rules =
    profile === 'inspector'
      ? [inspectorEgressRule(input.address)]
      : profile === 'online'
        ? (input.egress ?? []).map(({ cidr, port }) => ({
            to: [{ ipBlock: { cidr } }],
            ports: [{ protocol: 'TCP' as const, port }],
          }))
        : [];
  return {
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
      egress: rules,
    },
  };
};

type ChildPodExpectation = {
  name: string;
  namespace: string;
  uid: string;
  intent: string;
  image: string;
  pids: ChildPidsLimit;
  profile: ChildPodProfile;
};

/**
 * Collect every field that differs from the creation intent. The controller
 * reports the field paths, never their values, so the next failure names its
 * cause without exposing a credential.
 */
const childPodDrift = (
  parsed: ReturnType<typeof childPodObservationSchema.parse>,
  expected: ChildPodExpectation,
) => {
  const container = parsed.spec.containers[0];
  const pids = String(expected.pids);
  const online = expected.profile === 'online';
  const access = parsed.spec.volumes.find((volume) => volume.name === 'api-access');
  const expectedSources = [
    { serviceAccountToken: { path: 'token', expirationSeconds: 3600 } },
    {
      configMap: {
        name: 'kube-root-ca.crt',
        items: [{ key: 'ca.crt', path: 'ca.crt' }],
      },
    },
  ];
  const drift: string[] = [];
  const differs = (field: string, matches: boolean) => {
    if (!matches) {
      drift.push(field);
    }
  };
  differs('metadata.name', parsed.metadata.name === expected.name);
  differs('metadata.namespace', parsed.metadata.namespace === expected.namespace);
  differs('metadata.uid', parsed.metadata.uid === expected.uid);
  differs(
    "metadata.labels['malm.io/runtime-intent']",
    parsed.metadata.labels['malm.io/runtime-intent'] === expected.intent,
  );
  differs(
    "metadata.labels['malm.io/runtime-name']",
    parsed.metadata.labels['malm.io/runtime-name'] === expected.name,
  );
  differs('metadata.deletionTimestamp', parsed.metadata.deletionTimestamp === undefined);
  differs('spec.containers[0].image', container.image === expected.image);
  differs(
    "spec.nodeSelector['malm.io/child-pids']",
    parsed.spec.nodeSelector?.['malm.io/child-pids'] === pids,
  );
  differs(
    'spec.tolerations',
    parsed.spec.tolerations?.some(
      (toleration) =>
        toleration.key === 'malm.io/child-pids' &&
        toleration.operator === 'Equal' &&
        toleration.value === pids &&
        toleration.effect === 'NoSchedule',
    ) === true,
  );
  differs(
    'spec.volumes',
    !parsed.spec.volumes.some(
      (volume) =>
        volume.persistentVolumeClaim !== undefined ||
        (volume.projected !== undefined && (!online || volume.name !== 'api-access')),
    ),
  );
  differs(
    'spec.serviceAccountName',
    parsed.spec.serviceAccountName === childPodServiceAccount(expected.profile, expected.name),
  );
  if (online) {
    differs('spec.volumes.api-access', access !== undefined);
    differs('spec.volumes.api-access.projected', access?.projected?.defaultMode === 0o440);
    differs(
      'spec.volumes.api-access.projected.sources',
      isDeepStrictEqual(access?.projected?.sources, expectedSources),
    );
    differs(
      'spec.containers[0].volumeMounts',
      container.volumeMounts.some(
        (mount) =>
          mount.name === 'api-access' &&
          mount.mountPath === childServiceAccountMount &&
          mount.readOnly === true,
      ),
    );
  } else {
    differs('spec.volumes.api-access', access === undefined);
    differs(
      'spec.containers[0].volumeMounts',
      !container.volumeMounts.some((mount) => mount.mountPath === childServiceAccountMount),
    );
  }
  return drift;
};

const assertChildPod = (pod: unknown, expected: ChildPodExpectation) => {
  const parsed = childPodObservationSchema.parse(pod);
  const drift = childPodDrift(parsed, expected);
  if (drift.length) {
    throw new ChildPodError(
      'CHILD_POD_IDENTITY_CHANGED',
      'Child pod differs from its original placement intent at: ' + drift.join(', ') + '.',
    );
  }
  return parsed;
};

const observeChildPlacement = async (
  config: ExecutionControllerConfig,
  expected: {
    name: string;
    namespace: string;
    uid: string;
    intent: string;
    image: string;
    pids: ChildPidsLimit;
    profile: ChildPodProfile;
  },
  journal: string,
  signal: AbortSignal,
) => {
  const deadline = Date.now() + 120000;
  for (;;) {
    signal.throwIfAborted();
    const response = await controllerKubectl(config, [
      '-n',
      expected.namespace,
      'get',
      'pod',
      expected.name,
      '-o',
      'json',
    ]);
    const pod = assertChildPod(parseJson(response.stdout), expected);
    const nodeName = pod.spec.nodeName;
    const status = pod.status.containerStatuses?.[0];
    if (nodeName && status?.ready && status.restartCount === 0) {
      const worker = nodeSchema.parse(
        parseJson(
          (await controllerKubectl(config, ['get', 'node', nodeName, '-o', 'json'])).stdout,
        ),
      );
      if (readyNode(worker, nodeName)) {
        return { node_name: nodeName, node_uid: worker.metadata.uid };
      }
    }
    if (Date.now() >= deadline) {
      throw new ChildPodError(
        'CHILD_POD_PLACEMENT_UNCONFIRMED',
        'Child pod placement is unconfirmed; the pod never received its invocation.',
        journal,
        'inspect the child node pool, its taint and the pod events, then retry; the unverified pod is deleted by UID.',
      );
    }
    await delay(1000, undefined, { signal });
  }
};

/**
 * Refuse unless the scheduled node's kubelet proves the exact pid policy for this
 * kind. A refusal records the node, observed limit and time before it is thrown.
 */
export const verifyChildNodePids = async (
  config: ExecutionControllerConfig,
  node: { name: string; uid: string },
  journal: string,
  expected: ChildPidsLimit = 192,
) => {
  const response = await controllerKubectl(config, [
    'get',
    '--raw',
    '/api/v1/nodes/' + node.name + '/proxy/configz',
  ]);
  const configz = childConfigzSchema.parse(parseJson(response.stdout));
  const limit = Number(configz.kubeletconfig.podPidsLimit);
  if (limit !== expected) {
    await saveControllerFact(
      join(journal, 'node-pids-refused-' + randomUUID() + '.json'),
      childNodePidsRefusedSchema.parse({
        node_name: node.name,
        observed_pod_pids_limit: configz.kubeletconfig.podPidsLimit ?? null,
        observed_at: new Date().toISOString(),
      }),
    );
    throw new ChildPodError(
      'CHILD_POD_PID_LIMIT_REFUSED',
      'Child pods require pod-max-pids=' + String(expected) + ' on their scheduled node.',
      journal,
    );
  }
  return childNodePidsSchema.parse({
    node_name: node.name,
    node_uid: node.uid,
    pod_pids_limit: expected,
  });
};

const archiveChildAttempt = async (journal: string, intent: string) => {
  const archive = join(journal, 'attempts', intent);
  await mkdir(archive, { recursive: true, mode: 0o700 });
  // `intent.json` marks the live attempt and `pod-stopped.json` is its stop proof, so
  // they move last: a crash mid-archive leaves a stopped attempt, never a live-looking pod.
  const move = async (name: string) => {
    try {
      await rename(join(journal, name), join(archive, name));
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw error;
      }
    }
  };
  for (const entry of await readdir(journal, { withFileTypes: true })) {
    if (entry.name === 'attempts' || entry.name === 'intent.json') {
      continue;
    }
    if (entry.name === 'pod-stopped.json') {
      continue;
    }
    await move(entry.name);
  }
  await move('pod-stopped.json');
  await move('intent.json');
};

const assertPreparationPod = (
  pod: unknown,
  expected: {
    name: string;
    namespace: string;
    uid: string;
    intent: string;
    image: string;
    serviceAccountName: string;
    preparationId: string;
  },
) => {
  const parsed = preparationPodObservationSchema.parse(pod);
  const container = parsed.spec.containers[0];
  const projected = parsed.spec.volumes.filter(
    (volume): volume is { projected: { sources: unknown[] } } =>
      typeof volume === 'object' &&
      volume !== null &&
      'projected' in volume &&
      typeof volume.projected === 'object' &&
      volume.projected !== null &&
      'sources' in volume.projected,
  );
  if (
    parsed.metadata.name !== expected.name ||
    parsed.metadata.namespace !== expected.namespace ||
    parsed.metadata.uid !== expected.uid ||
    parsed.metadata.labels['malm.io/runtime-intent'] !== expected.intent ||
    parsed.metadata.labels['malm.io/runtime-name'] !== expected.name ||
    parsed.metadata.labels['malm.io/preparation-id'] !== expected.preparationId ||
    parsed.metadata.deletionTimestamp ||
    parsed.spec.serviceAccountName !== expected.serviceAccountName ||
    container?.name !== 'runtime' ||
    container.image !== expected.image ||
    !container.volumeMounts.some(
      (mount) => mount.name === 'coordinator-token' && mount.readOnly === true,
    ) ||
    projected.length !== 1 ||
    projected[0]?.projected.sources.length !== 1 ||
    parsed.spec.volumes.some(
      (volume) =>
        typeof volume === 'object' &&
        volume !== null &&
        ('secret' in volume || 'csi' in volume || 'persistentVolumeClaim' in volume),
    )
  ) {
    throw new ChildPodError(
      'PREPARATION_POD_IDENTITY_CHANGED',
      'Preparation coordinator pod differs from its original identity or holds a credential mount.',
    );
  }
  return parsed;
};

/**
 * A preparation pod's exec is authorized only while the live object still has the
 * UID recorded at creation. A replacement with the same name is never adopted.
 */
export const assertPreparationPodUid = async (
  config: ExecutionControllerConfig,
  pod: Pick<PreparationPod, 'namespace' | 'name' | 'uid'>,
) => {
  const response = await controllerKubectl(config, [
    '-n',
    pod.namespace,
    'get',
    'pod',
    pod.name,
    '-o',
    'json',
  ]);
  const observed = preparationPodObservationSchema.parse(parseJson(response.stdout));
  if (observed.metadata.uid !== pod.uid) {
    throw new ChildPodError(
      'PREPARATION_POD_UID_CHANGED',
      'Preparation coordinator pod UID changed; no exec was attempted.',
    );
  }
  return observed;
};

const observePreparationPlacement = async (
  config: ExecutionControllerConfig,
  expected: {
    name: string;
    namespace: string;
    uid: string;
    intent: string;
    image: string;
    serviceAccountName: string;
    preparationId: string;
  },
  journal: string,
  signal: AbortSignal,
) => {
  const deadline = Date.now() + 120000;
  for (;;) {
    signal.throwIfAborted();
    const response = await controllerKubectl(config, [
      '-n',
      expected.namespace,
      'get',
      'pod',
      expected.name,
      '-o',
      'json',
    ]);
    const pod = assertPreparationPod(parseJson(response.stdout), expected);
    const nodeName = pod.spec.nodeName;
    const status = pod.status.containerStatuses?.[0];
    if (nodeName && status?.ready && status.restartCount === 0) {
      const worker = nodeSchema.parse(
        parseJson(
          (await controllerKubectl(config, ['get', 'node', nodeName, '-o', 'json'])).stdout,
        ),
      );
      if (readyNode(worker, nodeName)) {
        return { node_name: nodeName, node_uid: worker.metadata.uid };
      }
    }
    if (Date.now() >= deadline) {
      throw new ChildPodError(
        'PREPARATION_POD_PLACEMENT_UNCONFIRMED',
        'Preparation coordinator placement is unconfirmed; the pod never received its invocation.',
        journal,
        'inspect the preparation namespace, child node pool and pod events, then retry; the unverified pod is deleted by UID.',
      );
    }
    await delay(1000, undefined, { signal });
  }
};

const assertPreparationBuilderPod = (
  pod: unknown,
  expected: {
    name: string;
    namespace: string;
    uid: string;
    intent: string;
    image: string;
    serviceAccountName: string;
    preparationId: string;
  },
) => {
  const parsed = preparationBuilderPodObservationSchema.parse(pod);
  if (
    parsed.metadata.name !== expected.name ||
    parsed.metadata.namespace !== expected.namespace ||
    parsed.metadata.uid !== expected.uid ||
    parsed.metadata.labels['malm.io/runtime-intent'] !== expected.intent ||
    parsed.metadata.labels['malm.io/preparation-id'] !== expected.preparationId ||
    parsed.metadata.deletionTimestamp ||
    parsed.spec.serviceAccountName !== expected.serviceAccountName ||
    parsed.spec.containers.some((container) => container.image !== expected.image) ||
    parsed.spec.volumes.some(
      (volume) =>
        typeof volume === 'object' &&
        volume !== null &&
        ('secret' in volume ||
          'csi' in volume ||
          'projected' in volume ||
          'persistentVolumeClaim' in volume),
    )
  ) {
    throw new ChildPodError(
      'PREPARATION_BUILDER_IDENTITY_CHANGED',
      'Preparation builder pod differs from its original identity or holds a credential mount.',
    );
  }
  return parsed;
};

/** Re-read the owned builder for an exec. The command separately checks its downward API UID. */
export const verifyPreparationBuilder = async (config: ExecutionControllerConfig, unit: string) => {
  const journal = preparationBuilderJournal(config, unit);
  const intent = await optionalControllerFact(
    join(journal, 'intent.json'),
    preparationBuilderIntentSchema,
  );
  const builder = await optionalControllerFact(
    join(journal, 'builder.json'),
    preparationBuilderSchema,
  );
  if (
    !intent ||
    !builder ||
    intent.unit !== unit ||
    builder.unit !== unit ||
    intent.namespace !== builder.namespace ||
    intent.name !== builder.name ||
    intent.preparation_id !== builder.preparation_id
  ) {
    throw new ChildPodError(
      'PREPARATION_BUILDER_IDENTITY_CHANGED',
      'Owned preparation builder is missing.',
      journal,
    );
  }
  const response = await controllerKubectl(config, [
    '-n',
    builder.namespace,
    'get',
    'pod',
    builder.name,
    '-o',
    'json',
  ]);
  assertPreparationBuilderPod(parseJson(response.stdout), {
    name: builder.name,
    namespace: builder.namespace,
    uid: builder.uid,
    intent: intent.intent_id,
    image: intent.image,
    serviceAccountName: intent.service_account_name,
    preparationId: builder.preparation_id,
  });
  return builder;
};

/**
 * Wait until the owned builder is scheduled and its local daemon is ready.
 */
const observePreparationBuilderReady = async (
  config: ExecutionControllerConfig,
  expected: {
    name: string;
    namespace: string;
    uid: string;
    intent: string;
    image: string;
    serviceAccountName: string;
    preparationId: string;
  },
  journal: string,
  signal: AbortSignal,
) => {
  const deadline = Date.now() + 120000;
  for (;;) {
    signal.throwIfAborted();
    const response = await controllerKubectl(config, [
      '-n',
      expected.namespace,
      'get',
      'pod',
      expected.name,
      '-o',
      'json',
    ]);
    const pod = assertPreparationBuilderPod(parseJson(response.stdout), expected);
    const status = pod.status.containerStatuses?.[0];
    if (pod.status.podIP && status?.ready && status.restartCount === 0) {
      return pod.status.podIP;
    }
    if (Date.now() >= deadline) {
      throw new ChildPodError(
        'PREPARATION_BUILDER_PLACEMENT_UNCONFIRMED',
        'Preparation builder placement is unconfirmed; the pod never accepted a build.',
        journal,
        'inspect the builder namespace, its admission policy and pod events, then retry; the unverified builder is deleted by UID.',
      );
    }
    await delay(1000, undefined, { signal });
  }
};

/**
 * Create the tokenless builder. Only an authorized controller exec can reach its daemon.
 */
const preparePreparationBuilder = async (
  config: ExecutionControllerConfig,
  input: PreparationPodBudget & {
    unit: string;
    preparationId: string;
    intentId: string;
    signal: AbortSignal;
  },
) => {
  const namespace = preparationBuilderNamespace(config);
  const image = preparationBuilderImage(config);
  const serviceAccountName = preparationBuilderServiceAccount(config);
  const journal = preparationBuilderJournal(config, input.unit);
  const name = preparationBuilderPodName(input.preparationId);
  input.signal.throwIfAborted();
  await mkdir(journal, { recursive: true, mode: 0o700 });
  await saveControllerFact(
    join(journal, 'intent.json'),
    preparationBuilderIntentSchema.parse({
      protocol: 'controller_preparation_builder_v1',
      unit: input.unit,
      preparation_id: input.preparationId,
      namespace,
      name,
      service_account_name: serviceAccountName,
      intent_id: input.intentId,
      image,
      artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    }),
  );
  const identity = { namespace, name, intent_id: input.intentId };
  const uid = await createComputeResource(
    config,
    journal,
    'pod',
    identity,
    preparationBuilderPodManifest({
      image,
      preparationId: input.preparationId,
      intent: input.intentId,
      name,
      namespace,
      serviceAccountName,
      apparmor: config.CONTROLLER_TRIAL_APPARMOR,
      cpuMillis: input.cpuMillis,
      memoryMiB: input.memoryMiB,
      diskMiB: input.diskMiB,
    }),
    input.signal,
  );
  const podIP = await observePreparationBuilderReady(
    config,
    {
      name,
      namespace,
      uid,
      intent: input.intentId,
      image,
      serviceAccountName,
      preparationId: input.preparationId,
    },
    journal,
    input.signal,
  );
  await saveControllerFact(
    join(journal, 'builder.json'),
    preparationBuilderSchema.parse({
      protocol: 'controller_preparation_builder_v1',
      unit: input.unit,
      preparation_id: input.preparationId,
      namespace,
      name,
      uid,
      pod_ip: podIP,
      observed_at: new Date().toISOString(),
    }),
  );
};

/**
 * Release the builder by its recorded UID. A create fence whose receipt was
 * lost is adopted; anything else at the name is a foreign object, which is
 * recorded by its UID and never touched. Idempotent, so every terminal path
 * can call it.
 */
export const releasePreparationBuilder = async (
  config: ExecutionControllerConfig,
  unit: string,
) => {
  const journal = preparationBuilderJournal(config, unit);
  const intent = await optionalControllerFact(
    join(journal, 'intent.json'),
    preparationBuilderIntentSchema,
  );
  if (!intent) {
    return;
  }
  const identity = {
    namespace: intent.namespace,
    name: intent.name,
    intent_id: intent.intent_id,
  };
  const recordedPod = await optionalControllerFact(
    join(journal, 'pod-created.json'),
    computeCreatedResourceSchema,
  );
  const pod = recordedPod ?? (await observeChildCreate(config, journal, 'pod', identity)).created;
  if (pod) {
    await deleteOwnedResource(
      config,
      journal,
      'pod',
      pod.namespace ?? intent.namespace,
      pod.name,
      pod.uid,
    );
  }
};

/** Create the builder before the coordinator. */
export const preparePreparationPod = async (
  config: ExecutionControllerConfig,
  input: PreparationPodBudget & { unit: string; directory: string },
  signal: AbortSignal,
) => {
  const image = config.CONTROLLER_COMPUTE_IMAGE;
  if (!image) {
    throw new ChildPodError(
      'PREPARATION_POD_IMAGE_MISSING',
      'Pod preparation requires the sealed compute image.',
    );
  }
  const unit = preparationPodUnitSchema.parse(input.unit);
  const namespace = preparationPodNamespace(config);
  const serviceAccountName = config.CONTROLLER_PREPARATION_COORDINATOR;
  const name = preparationPodName(unit);
  // A runtime image reference cannot be formed without the registry host, so
  // refuse before any journal fact or pod exists.
  const registryHost = preparationPodRegistryHost(config);
  // Refuse an unconfigured builder before any journal fact or pod exists.
  preparationBuilderNamespace(config);
  preparationBuilderImage(config);
  const identification = preparationId(unit);
  const journal = preparationJournal(config, unit);
  signal.throwIfAborted();
  await mkdir(journal, { recursive: true, mode: 0o700 });
  const intent_id = randomUUID();
  await saveControllerFact(
    join(journal, 'intent.json'),
    preparationPodIntentSchema.parse({
      protocol: 'controller_preparation_pod_v1',
      unit,
      entry: 'controller-prepare.js',
      namespace,
      name,
      intent_id,
      image,
      disk_mib: input.diskMiB,
      artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
      service_account_name: serviceAccountName,
    }),
  );
  const identity = { namespace, name, intent_id };
  const { cpuMillis, memoryMiB } = input;
  // Split the disk grant in whole MiB when both pods can get at least 1 MiB.
  const coordinatorDiskMiB = input.diskMiB === 1 ? 0.5 : Math.floor(input.diskMiB / 2);
  try {
    await preparePreparationBuilder(config, {
      unit,
      preparationId: identification,
      intentId: intent_id,
      cpuMillis,
      memoryMiB,
      diskMiB: input.diskMiB - coordinatorDiskMiB,
      signal,
    });
    const uid = await createComputeResource(
      config,
      journal,
      'pod',
      identity,
      preparationPodManifest({
        image,
        namespace,
        name,
        intent: intent_id,
        serviceAccountName,
        directory: input.directory,
        cpuMillis,
        memoryMiB,
        diskMiB: coordinatorDiskMiB,
        registryHost,
        preparationId: identification,
      }),
      signal,
    );
    const placement = await observePreparationPlacement(
      config,
      {
        name,
        namespace,
        uid,
        intent: intent_id,
        image,
        serviceAccountName,
        preparationId: identification,
      },
      journal,
      signal,
    );
    await verifyChildNodePids(
      config,
      { name: placement.node_name, uid: placement.node_uid },
      journal,
      128,
    );
    await saveControllerFact(
      join(journal, 'placement.json'),
      preparationPodPlacementSchema.parse({
        protocol: 'controller_preparation_pod_v1',
        unit,
        namespace,
        name,
        uid,
        node_name: placement.node_name,
        node_uid: placement.node_uid,
        pod_pids_limit: 128,
        intent_id,
        artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
      }),
    );
    return {
      unit,
      entry: 'controller-prepare.js' as const,
      namespace,
      name,
      uid,
      node_name: placement.node_name,
      node_uid: placement.node_uid,
      pod_pids_limit: 128 as const,
      intent_id,
      journal,
      directory: input.directory,
    };
  } catch (error) {
    try {
      await releasePreparationBuilder(config, unit);
      await discardChildPod(config, journal, namespace, name);
    } catch (cleanup) {
      throw new ChildPodError(
        'CHILD_POD_CLEANUP_UNCONFIRMED',
        (error instanceof Error ? error.message : 'Preparation pod creation failed.') +
          ' Cleanup also failed: ' +
          (cleanup instanceof Error ? cleanup.message : 'unknown error.'),
        journal,
      );
    }
    throw error;
  }
};

/**
 * One recovery path for every pod-mode preparation. It reads the recorded pod
 * identity, adopts a create fence whose receipt was lost, deletes only the
 * recorded UID and waits for absence, or proves the deterministic name never
 * appeared. A same-name pod with another UID is recorded as the replacement and
 * ends the action terminal; recovery never touches or adopts it. Every proof
 * carries the controller's observation time, so a stale journal fact never
 * blocks closure. A Kubernetes API error is left to the next controller tick.
 */
export const recoverPreparationPod = async (config: ExecutionControllerConfig, unit: string) => {
  // The builder is part of this preparation: every terminal path releases it
  // by UID before proving the coordinator gone. A foreign builder is recorded
  // and never adopted or touched.
  await releasePreparationBuilder(config, unit);
  const journal = preparationJournal(config, unit);
  const intent = await optionalControllerFact(
    join(journal, 'intent.json'),
    preparationPodIntentSchema,
  );
  let created = await optionalControllerFact(
    join(journal, 'pod-created.json'),
    computeCreatedResourceSchema,
  );
  const namespace = created?.namespace ?? intent?.namespace ?? preparationPodNamespace(config);
  const name = created?.name ?? intent?.name ?? preparationPodName(unit);
  let replacement: string | undefined;
  if (!created && intent) {
    // A create fence whose receipt was lost is reconciled through the same fence
    // adoption the child path uses. A pod that does not carry this fence is a
    // replacement, recorded for audit and never touched.
    const adopted = await observeChildCreate(config, journal, 'pod', intent);
    created = adopted.created;
    replacement = 'foreign_uid' in adopted ? adopted.foreign_uid : undefined;
  }
  if (!created) {
    if (replacement) {
      return {
        created: false as const,
        host: controllerPreparationPodAbsentHostSchema.parse({
          kind: 'pod',
          protocol: 'controller_preparation_pod_v1',
          unit,
          namespace,
          name,
          pod_absent: true,
          replacement_uid: replacement,
          observed_at: new Date().toISOString(),
        }),
      };
    }
    const observed = await controllerKubectl(config, [
      '-n',
      namespace,
      'get',
      'pod',
      name,
      '--ignore-not-found',
      '-o',
      'json',
    ]);
    // The create fence is saved before any create, so with no fence the controller
    // never created a pod here: whatever holds the name is foreign. Record it for
    // audit and end terminal; never touch, delete or adopt it.
    const foreign = observed.stdout.trim()
      ? resourceCreateObservationSchema.parse(parseJson(observed.stdout)).metadata.uid
      : undefined;
    return {
      created: false as const,
      host: controllerPreparationPodAbsentHostSchema.parse({
        kind: 'pod',
        protocol: 'controller_preparation_pod_v1',
        unit,
        namespace,
        name,
        pod_absent: true,
        ...(foreign ? { replacement_uid: foreign } : {}),
        observed_at: new Date().toISOString(),
      }),
    };
  }
  const deleted = await optionalControllerFact(
    join(journal, 'pod-deleted.json'),
    childResourceAbsentSchema,
  );
  const observed = await controllerKubectl(config, [
    '-n',
    namespace,
    'get',
    'pod',
    name,
    '--ignore-not-found',
    '-o',
    'json',
  ]);
  if (observed.stdout.trim()) {
    const liveUid = resourceCreateObservationSchema.parse(parseJson(observed.stdout)).metadata.uid;
    if (liveUid !== created.uid) {
      // Pod names are unique, so the recorded UID is provably gone. Record the
      // replacement for audit and end terminal; never touch, delete or adopt it.
      return {
        created: true as const,
        host: controllerPreparationPodHostSchema.parse({
          kind: 'pod',
          protocol: 'controller_preparation_pod_v1',
          unit,
          namespace,
          name,
          uid: created.uid,
          pod_absent: true,
          replacement_uid: liveUid,
          observed_at: new Date().toISOString(),
        }),
      };
    }
    await deleteOwnedResource(config, journal, 'pod', namespace, name, created.uid);
  } else if (!deleted) {
    // The pod is already absent; record the controller-observed deletion fact.
    await deleteOwnedResource(config, journal, 'pod', namespace, name, created.uid);
  }
  const absence = await readControllerFact(
    join(journal, 'pod-deleted.json'),
    childResourceAbsentSchema,
  );
  if (absence.name !== name || absence.uid !== created.uid) {
    throw new ChildPodError(
      'PREPARATION_POD_STOP_IDENTITY_CHANGED',
      'Preparation deletion differs from its recorded pod.',
      journal,
    );
  }
  return {
    created: true as const,
    host: controllerPreparationPodHostSchema.parse({
      kind: 'pod',
      protocol: 'controller_preparation_pod_v1',
      unit,
      namespace,
      name,
      uid: created.uid,
      pod_absent: true,
      ...(absence.replacement_uid ? { replacement_uid: absence.replacement_uid } : {}),
      observed_at: new Date().toISOString(),
    }),
  };
};

/**
 * Create the policy for this kind, then the pod, verify its node pid policy, and
 * stage nothing yet. An online kind first creates its own ServiceAccount, Role
 * and RoleBinding, reads them back and journals their UIDs. The caller stops the
 * pod in `finally`; a failed stop retains it.
 */
export const prepareChildPod = async (
  config: ExecutionControllerConfig,
  input: {
    unit: string;
    entry: ChildEntry;
    profile?: ChildPodProfile;
    /** The granted reviewer's pod and placed node, from the controller's placement. */
    reviewer?: { name: string; node: string };
    directory: string;
    diskMiB: number;
    address?: string;
    egress?: { cidr: string; port: number }[];
  },
  signal: AbortSignal,
) => {
  const image = config.CONTROLLER_COMPUTE_IMAGE;
  if (!image) {
    throw new ChildPodError(
      'CHILD_POD_IMAGE_MISSING',
      'Pod child execution requires the sealed compute image.',
    );
  }
  const profile = input.profile ?? childEntryProfile(input.entry);
  const unit = childUnitSchema.parse(input.unit);
  const pids = childEntryPids(input.entry);
  const online = profile === 'online';
  const reviewer = input.reviewer;
  if (!online && reviewer !== undefined) {
    throw new ChildPodError(
      'CHILD_POD_ACCESS_UNEXPECTED',
      'Only an online child pod receives a per-child reviewer grant.',
    );
  }
  if (online && (!reviewer || !/^trial-[a-f0-9]{32}$/u.test(reviewer.name))) {
    throw new ChildPodError(
      'CHILD_POD_ACCESS_MISSING',
      'An online child pod requires the one granted reviewer pod it may reach.',
    );
  }
  if (online && (!reviewer?.node || reviewer.node.length > 253)) {
    // Never widen the grant when the placement has not recorded a node.
    throw new ChildPodError(
      'CHILD_POD_ACCESS_MISSING',
      'An online child pod requires the reviewer node recorded by its controller placement.',
    );
  }
  if (online && !(input.egress ?? []).length) {
    throw new ChildPodError(
      'CHILD_POD_EGRESS_MISSING',
      'An online child pod requires its admitted kube API egress destinations.',
    );
  }
  const space = computeNamespace(config);
  const name = childName(unit);
  const journal = childJournal(config, unit);
  signal.throwIfAborted();
  await mkdir(journal, { recursive: true, mode: 0o700 });
  const existing = await optionalControllerFact(join(journal, 'intent.json'), childIntentSchema);
  if (existing) {
    if (
      existing.unit !== unit ||
      existing.namespace !== space ||
      existing.name !== name ||
      existing.disk_mib !== input.diskMiB ||
      existing.artifact_sha256 !== config.CONTROLLER_RUNTIME_SHA256
    ) {
      throw new ChildPodError(
        'CHILD_POD_INTENT_CONFLICT',
        'Child intent differs from this exact unit, bound and artifact.',
        journal,
      );
    }
    // A unit may run more than one sealed entry in order (analysis preparation, then the
    // analyst), and a deploy may republish the image while the cited artifact stays. The
    // earlier attempt is stopped and proven before it is archived.
    await childHostProof(config, unit, [unit]);
    await archiveChildAttempt(journal, existing.intent_id);
  }
  const intent_id = randomUUID();
  await saveControllerFact(
    join(journal, 'intent.json'),
    childIntentSchema.parse({
      protocol: 'controller_child_pod_v1',
      unit,
      entry: input.entry,
      namespace: space,
      name,
      intent_id,
      image,
      disk_mib: input.diskMiB,
      artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    }),
  );
  const metadata = { namespace: space, name, labels: labels(name, intent_id) };
  const identity = { namespace: space, name, intent_id };
  const create = (
    kind: 'networkpolicy' | 'pod',
    body: { metadata: object; [key: string]: unknown },
  ) => createComputeResource(config, journal, kind, identity, body, signal);
  let policyUid: string | undefined;
  let handle: ChildPod | undefined;
  try {
    policyUid = await create(
      'networkpolicy',
      childNetworkPolicy({
        namespace: space,
        name,
        intent: intent_id,
        profile,
        ...(input.address ? { address: input.address } : {}),
        ...(online ? { egress: input.egress } : {}),
      }),
    );
    const observedPolicy = parseJson(
      (await controllerKubectl(config, ['-n', space, 'get', 'networkpolicy', name, '-o', 'json']))
        .stdout,
    );
    if (ownedComputeUid(observedPolicy, identity) !== policyUid) {
      throw new ChildPodError(
        'CHILD_POD_POLICY_CHANGED',
        'Child network policy UID changed before the pod was created.',
        journal,
      );
    }
    const policy = childPolicyObservationSchema.parse(observedPolicy);
    const expectedGuard =
      profile === 'inspector'
        ? [inspectorEgressRule(input.address)]
        : online
          ? (input.egress ?? []).map(({ cidr, port }) => ({
              to: [{ ipBlock: { cidr } }],
              ports: [{ protocol: 'TCP' as const, port }],
            }))
          : [];
    if (
      !policy.spec.policyTypes.includes('Ingress') ||
      !policy.spec.policyTypes.includes('Egress') ||
      policy.spec.podSelector.matchLabels['malm.io/runtime-name'] !== name ||
      Boolean(policy.spec.ingress?.length) ||
      !isDeepStrictEqual(childPolicyEgressSchema.parse(policy.spec.egress ?? []), expectedGuard)
    ) {
      throw new ChildPodError(
        'CHILD_POD_POLICY_OPEN',
        'Child network policy does not bound traffic for its exact pod.',
        journal,
      );
    }
    await saveControllerFact(join(journal, 'networkpolicy-verified.json'), {
      uid: policyUid,
      observed_at: new Date().toISOString(),
    });
    if (reviewer) {
      await createChildAccess(
        config,
        journal,
        {
          namespace: space,
          name,
          intent: intent_id,
          reviewer: reviewer.name,
          node: reviewer.node,
        },
        signal,
      );
    }
    const podUid = await create('pod', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata,
      spec: childPodSpec({
        image,
        name,
        directory: input.directory,
        diskMiB: input.diskMiB,
        profile,
      }),
    });
    const placement = await observeChildPlacement(
      config,
      { name, namespace: space, uid: podUid, intent: intent_id, image, pids, profile },
      journal,
      signal,
    );
    handle = {
      unit,
      entry: input.entry,
      namespace: space,
      name,
      uid: podUid,
      node_name: placement.node_name,
      node_uid: placement.node_uid,
      policy_uid: policyUid,
      pod_pids_limit: pids,
      intent_id,
      journal,
      directory: input.directory,
    };
    const pidsProof = await verifyChildNodePids(
      config,
      { name: placement.node_name, uid: placement.node_uid },
      journal,
      pids,
    );
    await saveControllerFact(join(journal, 'node-pids.json'), pidsProof);
    await saveControllerFact(
      join(journal, 'placement.json'),
      childPlacementSchema.parse({
        namespace: space,
        name,
        uid: podUid,
        node_name: placement.node_name,
        node_uid: placement.node_uid,
        policy_uid: policyUid,
        pod_pids_limit: pids,
        intent_id,
        artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
      }),
    );
    return handle;
  } catch (error) {
    try {
      if (handle) {
        // A verified node identity can prove the full stop.
        await stopChildPod(config, handle);
      } else {
        // Placement never completed, so the pod never received its invocation.
        await discardChildPod(config, journal, space, name);
      }
    } catch (cleanup) {
      throw new ChildPodError(
        'CHILD_POD_CLEANUP_UNCONFIRMED',
        (error instanceof Error ? error.message : 'Child preparation failed.') +
          ' Cleanup also failed: ' +
          (cleanup instanceof Error ? cleanup.message : 'unknown error.'),
        journal,
      );
    }
    throw error;
  }
};

const kubeDelete = (
  config: ExecutionControllerConfig,
  namespace: string,
  kind: ChildResourceKind,
  name: string,
  uid: string,
) =>
  [
    config.CONTROLLER_KUBECTL,
    ...controllerKubectlArgs(config),
    `-n ${namespace} delete ${kind} ${name} --uid=${uid}`,
  ].join(' ');

/** Cluster-scoped grants are deleted without a namespace, by the same UID precondition. */
const kubeClusterDelete = (
  config: ExecutionControllerConfig,
  kind: ChildResourceKind,
  name: string,
  uid: string,
) =>
  [
    config.CONTROLLER_KUBECTL,
    ...controllerKubectlArgs(config),
    `delete ${kind} ${name} --uid=${uid}`,
  ].join(' ');

/** A retained child is evidence: every stop and delete site must refuse it. */
const assertChildNotRetained = async (journal: string, uid: string, command: string) => {
  const retained = await optionalControllerFact(
    join(journal, 'retained.json'),
    childRetainedSchema,
  );
  if (retained) {
    throw new ChildPodError(
      'CHILD_POD_RETAINED',
      `Child pod ${uid} was retained at ${retained.observed_at}: ${retained.reason}`,
      journal,
      `inspect it, then retire it explicitly and move the journal aside before retrying: ${command}`,
    );
  }
};

/**
 * The exact operator commands for a retained child, including the per-child grants
 * when the journal recorded them.
 */
const childRetireCommands = async (
  config: ExecutionControllerConfig,
  journal: string,
  namespace: string,
  name: string,
  podUid: string | undefined,
  policyUid: string | undefined,
) => {
  const access = await optionalControllerFact(join(journal, 'access.json'), childAccessSchema);
  return [
    ...(podUid ? [kubeDelete(config, namespace, 'pod', name, podUid)] : []),
    ...(policyUid ? [kubeDelete(config, namespace, 'networkpolicy', name, policyUid)] : []),
    ...(access
      ? [
          kubeDelete(config, namespace, 'serviceaccount', name, access.serviceaccount_uid),
          kubeDelete(config, namespace, 'role', name, access.role_uid),
          kubeDelete(config, namespace, 'rolebinding', name, access.rolebinding_uid),
          kubeClusterDelete(config, 'clusterrole', name, access.clusterrole_uid),
          kubeClusterDelete(config, 'clusterrolebinding', name, access.clusterrolebinding_uid),
        ]
      : []),
  ].join(' && ');
};

/** The sealed helper proves kubelet runtime, API pod and policy absence together. */
export const stopChildPod = async (config: ExecutionControllerConfig, pod: ChildPodStop) => {
  await assertChildNotRetained(
    pod.journal,
    pod.uid,
    await childRetireCommands(
      config,
      pod.journal,
      pod.namespace,
      pod.name,
      pod.uid,
      pod.policy_uid,
    ),
  );
  const identity: ChildRuntimeIdentity = {
    namespace: pod.namespace,
    name: pod.name,
    uid: pod.uid,
    node_name: pod.node_name,
    node_uid: pod.node_uid,
    policy_uid: pod.policy_uid,
    pod_pids_limit: pod.pod_pids_limit,
  };
  const proof = childStopProofSchema.parse(
    await kubernetesControl(config, {
      protocol: 'controller_child_v1',
      operation: 'stop',
      kubeconfig: controllerKubernetesKubeconfig(config),
      identity,
    }),
  );
  if (!isDeepStrictEqual(proof.identity, identity)) {
    throw new ChildPodError(
      'CHILD_POD_STOP_IDENTITY_CHANGED',
      'Child stop proof differs from its original pod, node and policy.',
      pod.journal,
    );
  }
  await saveControllerFact(join(pod.journal, 'pod-stopped.json'), proof);
  // The grants have no owner reference, so they are released by their journaled UIDs.
  await releaseChildAccess(config, pod.journal, pod.namespace, pod.name);
  // The emptyDir dies with its pod; no separate workspace release proof exists.
  return proof;
};

export const childJournalExists = async (config: ExecutionControllerConfig, unit: string) =>
  Boolean(
    await optionalControllerFact(
      join(childJournal(config, unit), 'intent.json'),
      childIntentSchema,
    ),
  );

/** Delete a pod that never received its invocation, without node evidence. */
const discardChildPod = async (
  config: ExecutionControllerConfig,
  journal: string,
  namespace: string,
  name: string,
) => {
  const created = await optionalControllerFact(
    join(journal, 'pod-created.json'),
    computeCreatedResourceSchema,
  );
  const policy = await optionalControllerFact(
    join(journal, 'networkpolicy-created.json'),
    computeCreatedResourceSchema,
  );
  await assertChildNotRetained(
    journal,
    created?.uid ?? name,
    await childRetireCommands(config, journal, namespace, name, created?.uid, policy?.uid),
  );
  if (created) {
    await deleteOwnedResource(config, journal, 'pod', namespace, name, created.uid);
  }
  if (policy) {
    await deleteOwnedResource(config, journal, 'networkpolicy', namespace, name, policy.uid);
  }
  await releaseChildAccess(config, journal, namespace, name);
};

/**
 * Delete a child that never received its invocation. Its pod, policy and workspace hold
 * no task evidence, so nothing is retained for inspection.
 */
export const releaseChildPod = async (
  config: ExecutionControllerConfig,
  pod: Pick<ChildPod, 'journal' | 'namespace' | 'name'>,
) => discardChildPod(config, pod.journal, pod.namespace, pod.name);

/**
 * Read a resource through its own journaled create fence: the object must carry the
 * exact `malm.io/runtime-create` annotation that `<kind>-requested.json` recorded
 * before the API call, and the intent label the fence belongs to. Anything else at
 * the name is a replacement, reported by UID so a caller can record it without
 * touching it. The adopted receipt is journaled once, here.
 */
const observeChildCreate = async (
  config: ExecutionControllerConfig,
  journal: string,
  kind: ChildResourceKind,
  intent: { namespace: string; name: string; intent_id: string },
) => {
  const requested = await optionalControllerFact(
    join(journal, kind + '-requested.json'),
    computeResourceRequestSchema,
  );
  const createId = requested?.metadata.annotations?.['malm.io/runtime-create'];
  if (!requested || !createId) {
    return { created: null };
  }
  const observed = await controllerKubectl(config, [
    '-n',
    intent.namespace,
    'get',
    kind,
    intent.name,
    '--ignore-not-found',
    '-o',
    'json',
  ]);
  if (!observed.stdout.trim()) {
    return { created: null };
  }
  const resource = resourceCreateObservationSchema.parse(parseJson(observed.stdout));
  if (
    resource.metadata.name !== intent.name ||
    (resource.metadata.namespace !== undefined &&
      resource.metadata.namespace !== intent.namespace) ||
    resource.metadata.annotations?.['malm.io/runtime-create'] !== createId ||
    resource.metadata.labels?.['malm.io/runtime-intent'] !== intent.intent_id ||
    resource.metadata.deletionTimestamp
  ) {
    return { created: null, foreign_uid: resource.metadata.uid };
  }
  const created = computeCreatedResourceSchema.parse({
    namespace: intent.namespace,
    name: intent.name,
    intent_id: intent.intent_id,
    uid: resource.metadata.uid,
  });
  await saveControllerFact(join(journal, kind + '-created.json'), created);
  return { created };
};

const adoptChildCreate = async (
  config: ExecutionControllerConfig,
  journal: string,
  kind: ChildResourceKind,
  intent: { namespace: string; name: string; intent_id: string },
) => (await observeChildCreate(config, journal, kind, intent)).created;

const assertChildAbsent = async (
  config: ExecutionControllerConfig,
  unit: string,
  intent: { namespace: string; name: string } | undefined,
) => {
  const space = intent?.namespace ?? computeNamespace(config);
  const name = intent?.name ?? childName(unit);
  const journal = childJournal(config, unit);
  for (const kind of [
    'pod',
    'networkpolicy',
    'serviceaccount',
    'role',
    'rolebinding',
    'clusterrole',
    'clusterrolebinding',
  ] as const) {
    const observed = await controllerKubectl(config, [
      ...(clusterScopedChildResource(kind) ? [] : ['-n', space]),
      'get',
      kind,
      name,
      '--ignore-not-found',
      '-o',
      'json',
    ]);
    if (observed.stdout.trim()) {
      throw new ChildPodError(
        'CHILD_POD_UNJOURNALED',
        'Child pod, policy or access remains without its original journal.',
        journal,
        'confirm the object carries no journaled create fence, then delete it by UID before retrying.',
      );
    }
  }
};

/**
 * One proof for every recorded child unit. A unit without a create proof must be
 * absent by its deterministic name; a created pod is stopped and verified, and a
 * pod or policy from a never-verified attempt is discarded by UID.
 *
 * Confirm-only and stop sites share it. It refuses a retained pod, but retires
 * pods a controller crash left behind:
 * one created but never verified (it never received its invocation), and a
 * verified orphan whose stop proof is missing (a crash between `node-pids.json`
 * and `pod-stopped.json` leaves a `sleep infinity` pod that would otherwise block
 * every retry).
 */
export const childHostProof = async (
  config: ExecutionControllerConfig,
  unit: string,
  units: string[] = [unit],
) => {
  const pods: ChildRuntimeIdentity[] = [];
  for (const member of [...new Set(units)]) {
    const journal = childJournal(config, member);
    const intent = await optionalControllerFact(join(journal, 'intent.json'), childIntentSchema);
    if (!intent) {
      await assertChildAbsent(config, member, undefined);
      continue;
    }
    let created = await optionalControllerFact(
      join(journal, 'pod-created.json'),
      computeCreatedResourceSchema,
    );
    let policy = await optionalControllerFact(
      join(journal, 'networkpolicy-created.json'),
      computeCreatedResourceSchema,
    );
    created ??= await adoptChildCreate(config, journal, 'pod', intent);
    policy ??= await adoptChildCreate(config, journal, 'networkpolicy', intent);
    const stopped = await optionalControllerFact(
      join(journal, 'pod-stopped.json'),
      childStopProofSchema,
    );
    const pids = await optionalControllerFact(join(journal, 'node-pids.json'), childNodePidsSchema);
    const expectedPids = childEntryPids(intent.entry);
    if (
      (pids && pids.pod_pids_limit !== expectedPids) ||
      (stopped && stopped.identity.pod_pids_limit !== expectedPids)
    ) {
      throw new ChildPodError(
        'CHILD_POD_PIDS_MISMATCH',
        `Child pod pid evidence (${String(pids?.pod_pids_limit ?? stopped?.identity.pod_pids_limit)}) differs from the ${String(expectedPids)} its entry requires; retain its journal.`,
        journal,
      );
    }
    if (!created) {
      // Discard any policy or grant a crash created before the pod was recorded, then
      // prove every name absent.
      await discardChildPod(config, journal, intent.namespace, intent.name);
      await assertChildAbsent(config, member, intent);
      continue;
    }
    const space = created.namespace ?? intent.namespace;
    if (!stopped && !pids) {
      // Created but never verified, so it never received its invocation: no work is
      // lost, and confirm-only sites discard it too, as they retire verified orphans.
      await discardChildPod(config, journal, space, created.name);
      await assertChildAbsent(config, member, intent);
      continue;
    }
    if (stopped) {
      if (
        stopped.identity.name !== created.name ||
        stopped.identity.namespace !== space ||
        stopped.identity.uid !== created.uid ||
        (policy !== null && stopped.identity.policy_uid !== policy.uid)
      ) {
        throw new ChildPodError(
          'CHILD_POD_STOP_IDENTITY_CHANGED',
          'Child stop proof differs from its recorded pod.',
          journal,
        );
      }
      // A crash between the pod stop and its grant release leaves the grants journaled.
      await releaseChildAccess(config, journal, space, created.name);
      pods.push(stopped.identity);
      continue;
    }
    if (!pids || !policy) {
      throw new ChildPodError(
        'CHILD_POD_IDENTITY_INCOMPLETE',
        'Child pod identity is incomplete; retain its journal.',
        journal,
      );
    }
    // A verified pod without a stop proof was orphaned by a controller crash, not left
    // running by this site: it is retired here by UID unless an export retained it.
    const identity = childRuntimeIdentitySchema.parse({
      namespace: space,
      name: created.name,
      uid: created.uid,
      node_name: pids.node_name,
      node_uid: pids.node_uid,
      policy_uid: policy.uid,
      pod_pids_limit: pids.pod_pids_limit,
    });
    await stopChildPod(config, { ...identity, journal });
    pods.push(identity);
  }
  return {
    kind: 'pod' as const,
    protocol: 'controller_child_pod_v1' as const,
    unit: childUnitSchema.parse(unit),
    pods,
    node_runtime_absent: true as const,
    workspace_absent: true as const,
    observed_at: new Date().toISOString(),
  };
};
