import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseJson } from '@malm/contracts';
import type { ControllerPlacement } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { optionalControllerFact, readControllerFact, saveControllerFact } from '../state.ts';
import {
  apiServiceSchema,
  apiSlicesSchema,
  computeAllocationSchema,
  computeCreatedResourceSchema,
  computePlacementIntentSchema,
  computeResourceRequestSchema,
  ownedComputeResourceSchema,
} from './compute.schema.ts';
import type { ComputeAllocation } from './compute.schema.ts';

type ComputeResourceIdentity = { name: string; namespace?: string; intent_id: string };

export const ownedComputeUid = (value: unknown, expected: ComputeResourceIdentity) => {
  const { metadata } = ownedComputeResourceSchema.parse(value);
  if (
    metadata.name !== expected.name ||
    metadata.namespace !== expected.namespace ||
    metadata.labels['malm.io/runtime-intent'] !== expected.intent_id ||
    metadata.deletionTimestamp
  ) {
    throw new Error('Compute resource differs from its original placement intent.');
  }
  return metadata.uid;
};

export const createComputeResource = async (
  config: ExecutionControllerConfig,
  journal: string,
  kind: string,
  identity: ComputeResourceIdentity,
  body: { metadata: object; [key: string]: unknown },
  signal: AbortSignal,
) => {
  const request = join(journal, kind + '-requested.json');
  // Each operation can create once. A second caller cannot reuse its create fence.
  const createId = randomUUID();
  await saveControllerFact(request, {
    ...body,
    metadata: { ...body.metadata, annotations: { 'malm.io/runtime-create': createId } },
  });
  signal.throwIfAborted();
  const namespace = identity.namespace ? ['-n', identity.namespace] : [];
  let response;
  try {
    response = await controllerKubectl(config, [
      ...namespace,
      'create',
      '-f',
      request,
      '-o',
      'json',
    ]);
  } catch {
    response = await controllerKubectl(config, [
      ...namespace,
      'get',
      kind,
      identity.name,
      '-o',
      'json',
    ]);
  }
  const observed = ownedComputeResourceSchema.parse(parseJson(response.stdout));
  if (observed.metadata.annotations?.['malm.io/runtime-create'] !== createId) {
    throw new Error('Compute resource differs from its original create request.');
  }
  const uid = ownedComputeUid(observed, identity);
  await saveControllerFact(join(journal, kind + '-created.json'), { ...identity, uid });
  return uid;
};

export const computeApiNetworkPolicy = async (
  config: ExecutionControllerConfig,
  metadata: { name: string },
) => {
  const get = async (args: string[]) =>
    parseJson((await controllerKubectl(config, ['-n', 'default', ...args, '-o', 'json'])).stdout);
  const [service, slices] = await Promise.all([
    get(['get', 'service', 'kubernetes']).then((value) => apiServiceSchema.parse(value)),
    get(['get', 'endpointslices', '-l', 'kubernetes.io/service-name=kubernetes']).then((value) =>
      apiSlicesSchema.parse(value),
    ),
  ]);
  const servicePort = service.spec.ports.find((port) => port.name === 'https');
  const destinations = slices.items.flatMap((slice) => {
    const port = slice.ports.find((entry) => entry.name === 'https');
    return port
      ? slice.endpoints
          .filter((endpoint) => endpoint.conditions.ready)
          .flatMap((endpoint) =>
            endpoint.addresses.map((address) => ({ address, port: port.port })),
          )
      : [];
  });
  if (!servicePort || !destinations.length) {
    throw new Error('The compute runtime requires a ready Kubernetes API endpoint.');
  }
  destinations.push({ address: service.spec.clusterIP, port: servicePort.port });
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata,
    spec: {
      podSelector: {
        matchLabels: { 'malm.io/runtime-name': metadata.name, 'malm-runtime': 'compute' },
      },
      policyTypes: ['Egress'],
      egress: destinations.map(({ address, port }) => ({
        to: [{ ipBlock: { cidr: address + '/32' } }],
        ports: [{ protocol: 'TCP', port }],
      })),
    },
  };
};

export const grantComputeTrialAccess = async (
  config: ExecutionControllerConfig,
  allocation: ComputeAllocation,
  trial: ControllerPlacement,
  signal: AbortSignal,
) => {
  const { namespace, name: runtime, intent_id } = allocation;
  const { name, uid, node_name } = trial.identity;
  if (trial.identity.namespace !== namespace || trial.intent.pod_name !== name) {
    throw new Error('Trial access must stay within the original compute namespace.');
  }
  const root = join(config.CONTROLLER_STATE_DIRECTORY, 'compute', runtime);
  const [saved, intent] = await Promise.all([
    readControllerFact(join(root, 'placement.json'), computeAllocationSchema),
    readControllerFact(join(root, 'placement-intent.json'), computePlacementIntentSchema),
  ]);
  if (
    !isDeepStrictEqual(saved, allocation) ||
    intent.intent_id !== intent_id ||
    !(intent.runtime_group ?? [intent.scope]).some((scope) => isDeepStrictEqual(scope, trial.scope))
  ) {
    throw new Error('Trial access differs from its original compute allocation and scope.');
  }
  const journal = join(root, 'access', name);
  await mkdir(journal, { recursive: true, mode: 0o700 });
  const apiVersion = 'rbac.authorization.k8s.io/v1';
  const apiGroup = 'rbac.authorization.k8s.io';
  const clusterMetadata = { name, labels: { 'malm.io/runtime-intent': intent_id } };
  const metadata = {
    ...clusterMetadata,
    namespace,
    ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name, uid }],
  };
  const subjects = [{ kind: 'ServiceAccount', name: runtime, namespace }];
  const named = { namespace, name, intent_id };
  const cluster = { name, intent_id };
  await createComputeResource(
    config,
    journal,
    'role',
    named,
    {
      apiVersion,
      kind: 'Role',
      metadata,
      rules: [
        {
          apiGroups: [''],
          resources: ['pods', 'persistentvolumeclaims'],
          resourceNames: [name],
          verbs: ['get'],
        },
        {
          apiGroups: [''],
          resources: ['pods/exec'],
          resourceNames: [name],
          verbs: ['get', 'create'],
        },
      ],
    },
    signal,
  );
  await createComputeResource(
    config,
    journal,
    'clusterrole',
    cluster,
    {
      apiVersion,
      kind: 'ClusterRole',
      metadata: clusterMetadata,
      rules: [
        { apiGroups: [''], resources: ['nodes'], resourceNames: [node_name], verbs: ['get'] },
      ],
    },
    signal,
  );
  await createComputeResource(
    config,
    journal,
    'clusterrolebinding',
    cluster,
    {
      apiVersion,
      kind: 'ClusterRoleBinding',
      metadata: clusterMetadata,
      roleRef: { apiGroup, kind: 'ClusterRole', name },
      subjects,
    },
    signal,
  );
  await createComputeResource(
    config,
    journal,
    'rolebinding',
    named,
    {
      apiVersion,
      kind: 'RoleBinding',
      metadata,
      roleRef: { apiGroup, kind: 'Role', name },
      subjects,
    },
    signal,
  );
};

/** Remove the exact grants, including cluster-scoped objects that Pod GC cannot own. */
export const revokeComputeTrialAccess = async (
  config: ExecutionControllerConfig,
  allocation: ComputeAllocation,
  trialPod: string,
) => {
  if (!/^trial-[a-f0-9]{32}$/u.test(trialPod)) {
    throw new Error('Compute revocation requires an exact agent pod name.');
  }
  const { name, namespace, intent_id } = allocation;
  const journal = join(config.CONTROLLER_STATE_DIRECTORY, 'compute', name, 'access', trialPod);
  const api = '/apis/rbac.authorization.k8s.io/v1';
  for (const [kind, namespaced] of [
    ['rolebinding', true],
    ['clusterrolebinding', false],
    ['role', true],
    ['clusterrole', false],
  ] as const) {
    const requested = await optionalControllerFact(
      join(journal, kind + '-requested.json'),
      computeResourceRequestSchema,
    );
    if (!requested) {
      continue;
    }
    const identity = { name: trialPod, ...(namespaced ? { namespace } : {}), intent_id };
    const args = [
      ...(namespaced ? ['-n', namespace] : []),
      'get',
      kind,
      trialPod,
      '--ignore-not-found',
      '-o',
      'json',
    ];
    const current = await controllerKubectl(config, args);
    if (!current.stdout.trim()) {
      continue;
    }
    const observed = ownedComputeResourceSchema.parse(parseJson(current.stdout));
    const uid = ownedComputeUid(observed, identity);
    const created = await optionalControllerFact(
      join(journal, kind + '-created.json'),
      computeCreatedResourceSchema,
    );
    const createId = requested.metadata.annotations?.['malm.io/runtime-create'];
    if (
      created
        ? !isDeepStrictEqual(created, { ...identity, uid })
        : !createId || observed.metadata.annotations?.['malm.io/runtime-create'] !== createId
    ) {
      throw new Error('Compute access resource changed before revocation.');
    }
    const request = join(journal, kind + '-delete.json');
    await saveControllerFact(request, {
      apiVersion: 'v1',
      kind: 'DeleteOptions',
      preconditions: { uid },
    });
    const url = api + (namespaced ? '/namespaces/' + namespace : '') + '/' + kind + 's/' + trialPod;
    try {
      await controllerKubectl(config, ['delete', '--raw', url, '-f', request]);
    } catch {
      // A lost response is reconciled by observation without deleting a new identity.
    }
    if ((await controllerKubectl(config, args)).stdout.trim()) {
      throw new Error('Original compute access revocation is unconfirmed.');
    }
  }
};
