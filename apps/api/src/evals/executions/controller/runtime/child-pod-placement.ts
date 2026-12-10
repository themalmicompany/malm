import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { parseJson } from '@malm/contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { saveControllerFact } from '../state.ts';
import { ChildPodError } from './child-access.ts';
import { childPodServiceAccount, childServiceAccountMount } from './child-pod-manifests.ts';
import type { ChildPodProfile } from './child-pod-names.ts';
import { nodeSchema, readyNode } from './compute.schema.ts';
import {
  childConfigzSchema,
  childNodePidsRefusedSchema,
  childNodePidsSchema,
  childPodObservationSchema,
} from './child.schema.ts';
import type { ChildPidsLimit } from './child.schema.ts';

type ChildPodExpectation = {
  name: string;
  namespace: string;
  uid: string;
  intent: string;
  image: string;
  pids: ChildPidsLimit;
  profile: ChildPodProfile;
};

type ChildPodObservation = ReturnType<typeof childPodObservationSchema.parse>;

/** Field paths of the token mount and volume that differ from the child's profile. */
const childTokenDrift = (
  parsed: ChildPodObservation,
  online: boolean,
  differs: (field: string, matches: boolean) => void,
) => {
  const container = parsed.spec.containers[0];
  const access = parsed.spec.volumes.find((volume) => volume.name === 'api-access');
  if (!online) {
    differs('spec.volumes.api-access', access === undefined);
    differs(
      'spec.containers[0].volumeMounts',
      !container.volumeMounts.some((mount) => mount.mountPath === childServiceAccountMount),
    );
    return;
  }
  const expectedSources = [
    { serviceAccountToken: { path: 'token', expirationSeconds: 3600 } },
    {
      configMap: {
        name: 'kube-root-ca.crt',
        items: [{ key: 'ca.crt', path: 'ca.crt' }],
      },
    },
  ];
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
};

/**
 * Collect every field that differs from the creation intent. The controller
 * reports the field paths, never their values, so the next failure names its
 * cause without exposing a credential.
 */
const childPodDrift = (parsed: ChildPodObservation, expected: ChildPodExpectation) => {
  const container = parsed.spec.containers[0];
  const pids = String(expected.pids);
  const online = expected.profile === 'online';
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
  childTokenDrift(parsed, online, differs);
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

/** The pod's node once its one container is ready without a restart and the node is Ready. */
export const readyPodPlacement = async (
  config: ExecutionControllerConfig,
  pod: {
    spec: { nodeName?: string | undefined };
    status: { containerStatuses?: { ready: boolean; restartCount: number }[] | undefined };
  },
) => {
  const nodeName = pod.spec.nodeName;
  const status = pod.status.containerStatuses?.[0];
  if (!nodeName || !status?.ready || status.restartCount !== 0) {
    return undefined;
  }
  const worker = nodeSchema.parse(
    parseJson((await controllerKubectl(config, ['get', 'node', nodeName, '-o', 'json'])).stdout),
  );
  return readyNode(worker, nodeName)
    ? { node_name: nodeName, node_uid: worker.metadata.uid }
    : undefined;
};

export const observeChildPlacement = async (
  config: ExecutionControllerConfig,
  expected: ChildPodExpectation & { journal: string; signal: AbortSignal },
) => {
  const deadline = Date.now() + 120000;
  for (;;) {
    expected.signal.throwIfAborted();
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
    const placement = await readyPodPlacement(config, pod);
    if (placement) {
      return placement;
    }
    if (Date.now() >= deadline) {
      // The cluster is full, not broken: callers wait and retry instead of counting a failure.
      const unschedulable = pod.status.conditions?.some(
        ({ type, status, reason }) =>
          type === 'PodScheduled' && status === 'False' && reason === 'Unschedulable',
      );
      throw new ChildPodError(
        unschedulable ? 'CHILD_POD_UNSCHEDULABLE' : 'CHILD_POD_PLACEMENT_UNCONFIRMED',
        'Child pod placement is unconfirmed; the pod never received its invocation.',
        expected.journal,
        'inspect the child node pool, its taint and the pod events, then retry; the unverified pod is deleted by UID.',
      );
    }
    await delay(1000, undefined, { signal: expected.signal });
  }
};

/**
 * Refuse unless the scheduled node's kubelet proves the exact pid policy for this
 * kind. A refusal records the node, observed limit and time before it is thrown.
 */
export const verifyChildNodePids = async (
  config: ExecutionControllerConfig,
  input: { node: { name: string; uid: string }; journal: string; expected?: ChildPidsLimit },
) => {
  const { node, journal, expected = 192 } = input;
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
