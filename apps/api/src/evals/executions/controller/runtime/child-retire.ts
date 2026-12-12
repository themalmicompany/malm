import { mkdir, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { errorCode } from '@malm/os-compat';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import {
  controllerKubectlArgs,
  controllerKubernetesKubeconfig,
  kubernetesControl,
} from '../control.ts';
import { kubernetesChild } from '../sandbox/kubernetes-child.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { ChildPodError, deleteOwnedResource, releaseChildAccess } from './child-access.ts';
import type { ChildResourceKind } from './child-access.ts';
import { childEnvironmentPod } from './child-pod-names.ts';
import type { ChildPod, ChildPodStop } from './child-pod-names.ts';
import { computeCreatedResourceSchema } from './compute.schema.ts';
import {
  childAccessSchema,
  childIntentSchema,
  childJournal,
  childRetainedSchema,
  childStopProofSchema,
} from './child.schema.ts';
import type { ChildRuntimeIdentity } from './child.schema.ts';

type ChildObject = { kind: ChildResourceKind; name: string; uid: string };

// child-access.ts holds the same table privately; it cannot be edited until its lint debt is paid.
const childResourcePaths: Record<ChildResourceKind, (namespace: string, name: string) => string> = {
  pod: (namespace, name) => `/api/v1/namespaces/${namespace}/pods/${name}`,
  networkpolicy: (namespace, name) =>
    `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies/${name}`,
  serviceaccount: (namespace, name) => `/api/v1/namespaces/${namespace}/serviceaccounts/${name}`,
  role: (namespace, name) =>
    `/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/roles/${name}`,
  rolebinding: (namespace, name) =>
    `/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings/${name}`,
  clusterrole: (_namespace, name) => `/apis/rbac.authorization.k8s.io/v1/clusterroles/${name}`,
  clusterrolebinding: (_namespace, name) =>
    `/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/${name}`,
};

/**
 * kubectl has no `--uid` flag, so the operator deletes through the raw API with a UID
 * precondition: a same-named replacement answers 409 and survives.
 */
const kubeDelete = (
  config: ExecutionControllerConfig,
  target: ChildObject & { namespace: string },
) => {
  const body = JSON.stringify({
    apiVersion: 'v1',
    kind: 'DeleteOptions',
    preconditions: { uid: target.uid },
  });
  return [
    `printf '%s' '${body}' |`,
    config.CONTROLLER_KUBECTL,
    ...controllerKubectlArgs(config),
    `delete --raw '${childResourcePaths[target.kind](target.namespace, target.name)}' -f -`,
  ].join(' ');
};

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

/** Whether an export failure retained this unit's child for operator inspection. */
export const childRetained = async (config: ExecutionControllerConfig, unit: string) =>
  Boolean(
    await optionalControllerFact(
      join(childJournal(config, unit), 'retained.json'),
      childRetainedSchema,
    ),
  );

/**
 * The exact operator commands for a retained child, including the per-child grants
 * when the journal recorded them.
 */
const childRetireCommands = async (
  config: ExecutionControllerConfig,
  journal: string,
  target: {
    namespace: string;
    name: string;
    podUid?: string | undefined;
    policyUid?: string | undefined;
  },
) => {
  const { namespace, name, podUid, policyUid } = target;
  const access = await optionalControllerFact(join(journal, 'access.json'), childAccessSchema);
  return [
    ...(podUid ? [kubeDelete(config, { namespace, kind: 'pod', name, uid: podUid })] : []),
    ...(policyUid
      ? [kubeDelete(config, { namespace, kind: 'networkpolicy', name, uid: policyUid })]
      : []),
    ...(access
      ? [
          kubeDelete(config, {
            namespace,
            kind: 'serviceaccount',
            name,
            uid: access.serviceaccount_uid,
          }),
          kubeDelete(config, { namespace, kind: 'role', name, uid: access.role_uid }),
          kubeDelete(config, { namespace, kind: 'rolebinding', name, uid: access.rolebinding_uid }),
          kubeDelete(config, {
            namespace,
            kind: 'clusterrole',
            name,
            uid: access.clusterrole_uid,
          }),
          kubeDelete(config, {
            namespace,
            kind: 'clusterrolebinding',
            name,
            uid: access.clusterrolebinding_uid,
          }),
        ]
      : []),
  ].join(' && ');
};

/** The sealed helper proves kubelet runtime, API pod and policy absence together. */
export const stopChildPod = async (config: ExecutionControllerConfig, pod: ChildPodStop) => {
  await assertChildNotRetained(
    pod.journal,
    pod.uid,
    await childRetireCommands(config, pod.journal, {
      namespace: pod.namespace,
      name: pod.name,
      podUid: pod.uid,
      policyUid: pod.policy_uid,
    }),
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
  await releaseChildAccess(config, pod.journal, { namespace: pod.namespace, name: pod.name });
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

/** Discard through the environment, by intent label, when it placed this unit's child. */
const discardEnvironmentChild = async (config: ExecutionControllerConfig, journal: string) => {
  const intent = await optionalControllerFact(join(journal, 'intent.json'), childIntentSchema);
  const environment = intent && childEnvironmentPod(intent);
  if (environment) {
    await kubernetesChild.discard(config, { pod: environment, journal });
  }
  return Boolean(environment);
};

/**
 * Delete a pod that never received its invocation, without node evidence. A pod the
 * environment placed is found by its intent label, so a create whose reply was lost is
 * still removed; a foreign object at the name is never touched.
 */
export const discardChildPod = async (
  config: ExecutionControllerConfig,
  pod: Pick<ChildPod, 'journal' | 'namespace' | 'name'>,
) => {
  const { journal, namespace, name } = pod;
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
    await childRetireCommands(config, journal, {
      namespace,
      name,
      podUid: created?.uid,
      policyUid: policy?.uid,
    }),
  );
  if (await discardEnvironmentChild(config, journal)) {
    return;
  }
  if (created) {
    await deleteOwnedResource(config, journal, { kind: 'pod', namespace, name, uid: created.uid });
  }
  if (policy) {
    await deleteOwnedResource(config, journal, {
      kind: 'networkpolicy',
      namespace,
      name,
      uid: policy.uid,
    });
  }
  await releaseChildAccess(config, journal, { namespace, name });
};

/**
 * Delete a child that never received its invocation. Its pod, policy and workspace hold
 * no task evidence, so nothing is retained for inspection.
 */
export const releaseChildPod = async (
  config: ExecutionControllerConfig,
  pod: Pick<ChildPod, 'journal' | 'namespace' | 'name'>,
) => discardChildPod(config, pod);

export const archiveChildAttempt = async (journal: string, intent: string) => {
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
