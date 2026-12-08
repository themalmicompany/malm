import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { executionControllerConfigSchema } from '../config.schema.ts';
import type * as Control from '../control.ts';
import { host } from './child-pod-host.fixture.ts';
import {
  artifact,
  childStopProof,
  config,
  currentPodLabels,
  currentPolicy,
  directory,
  image,
  journal,
  kubectl,
  name,
  namespace,
  node,
  nodeUid,
  now,
  observedPod,
  podUid,
  policyUid,
  prepare,
  resetChildPodHost,
  unit,
} from './child-pod.fixture.ts';
import { childHostProof, prepareChildPod, stopChildPod, verifyChildNodePids } from './child-pod.ts';

vi.mock('../control.ts', async (importOriginal) => {
  const { host: double } = await import('./child-pod-host.fixture.ts');
  return {
    ...(await importOriginal<typeof Control>()),
    controllerKubectl: double.kubectl,
    kubernetesControl: double.control,
  };
});
vi.mock('../state.ts', async () => (await import('./child-pod-host.fixture.ts')).stateDouble());
vi.mock('./compute-access.ts', async (importOriginal) => {
  const { host: double } = await import('./child-pod-host.fixture.ts');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    createComputeResource: double.create,
  };
});
vi.mock('node:fs/promises', async () => {
  const { host: double } = await import('./child-pod-host.fixture.ts');
  return { mkdir: double.mkdir, readdir: double.readdir, rename: double.rename };
});

beforeEach(resetChildPodHost);

afterEach(() => {
  vi.useRealTimers();
});

/** The same sealed compute setup as a local install (`malm server up`) renders. */
const localInstallConfig = () =>
  executionControllerConfigSchema.parse({
    CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
    CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
    CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
    CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
    CONTROLLER_RUNTIME_SHA256: artifact,
    CONTROLLER_COMPUTE_IMAGE: image,
    CONTROLLER_REGISTRY_ENDPOINT: 'https://registry.example',
    CONTROLLER_REGISTRY_CA_FILE: '/private/registry-ca.crt',
    CONTROLLER_REGISTRY_CERT_FILE: '/private/registry.crt',
    CONTROLLER_REGISTRY_KEY_FILE: '/private/registry.key',
    CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
    CONTROLLER_PYTHON: '/usr/bin/python3',
    CONTROLLER_CHILD_TOKEN_FILE: '/private/child-token',
    CONTROLLER_CHILD_HOME: '/private/home',
    CONTROLLER_LOCAL_INSTALL: '1',
    CONTROLLER_TRIAL_APPARMOR: 'local-unavailable',
    CONTROLLER_NAMESPACE: 'malm-local-trials',
    CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
    CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
    CONTROLLER_PROTECTED_ADDRESSES: '["10.68.0.2"]',
    CONTROLLER_ADMISSION_ENABLED: '0',
    S3_ENDPOINT: 'http://127.0.0.1:8333',
    S3_REGION: 'test',
    S3_BUCKET: 'test',
    S3_ACCESS_KEY_ID: 'fixture-access-key',
    S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
  });

test('the child lifecycle journal records the node policy and stop proof', async () => {
  const prepared = await prepare();

  const { intent_id, ...rest } = prepared;
  expect(rest).toStrictEqual({
    unit,
    entry: 'controller-report.js',
    namespace,
    name,
    uid: podUid,
    node_name: 'node-a',
    node_uid: nodeUid,
    policy_uid: policyUid,
    pod_pids_limit: 192,
    journal,
    directory,
  });
  expect(intent_id).toMatch(/^[0-9a-f-]{36}$/u);
  expect(host.facts.get(join(journal, 'node-pids.json'))).toStrictEqual({
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 192,
  });
});

test('a pod or policy UID change is rejected before execution', async () => {
  const drifted = observedPod({
    metadata: { name, namespace, uid: randomUUID(), labels: currentPodLabels() },
  });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    return line.includes('get pod') ? kubectl(drifted) : kubectl(currentPolicy());
  });

  await expect(prepare()).rejects.toThrow('Child pod differs from its original placement intent');
});

test('a pod missing the admitted image or pid pool is rejected', async () => {
  const drifted = observedPod({
    spec: {
      ...observedPod().spec,
      nodeSelector: {},
    },
  });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    return line.includes('get pod') ? kubectl(drifted) : kubectl(currentPolicy());
  });

  await expect(prepare()).rejects.toThrow('Child pod differs from its original placement intent');
});

/** Serve one drifted observation for the pod; everything else stays admitted. */
const observeDriftedPod = (drift: (pod: ReturnType<typeof observedPod>) => unknown) => {
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    if (line.includes('get pod')) {
      return kubectl(drift(observedPod()));
    }
    return kubectl(currentPolicy());
  });
};

test('a local install accepts the default ServiceAccount the API server records', async () => {
  const local = localInstallConfig();
  const localNamespace = local.CONTROLLER_NAMESPACE;
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('proxy/configz')) {
      return kubectl({ kubeletconfig: { podPidsLimit: 192 } });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    if (line.includes('get pod')) {
      return kubectl(
        observedPod({
          metadata: { name, namespace: localNamespace, uid: podUid, labels: currentPodLabels() },
        }),
      );
    }
    if (line.includes('get networkpolicy')) {
      return kubectl({
        ...currentPolicy(),
        metadata: { ...currentPolicy().metadata, namespace: localNamespace },
      });
    }
    return Promise.resolve({ stdout: '' });
  });

  await expect(
    prepareChildPod(
      local,
      { unit, entry: 'controller-report.js', directory, diskMiB: 128 },
      new AbortController().signal,
    ),
  ).resolves.toMatchObject({ namespace: localNamespace, name, uid: podUid });
});

test('another ServiceAccount on an offline child is rejected by field name', async () => {
  observeDriftedPod((pod) => ({
    ...pod,
    spec: { ...pod.spec, serviceAccountName: 'malm-runtime' },
  }));

  await expect(prepare()).rejects.toThrow(
    'Child pod differs from its original placement intent at: spec.serviceAccountName.',
  );
});

test('a projected token on an offline child is rejected by field name', async () => {
  observeDriftedPod((pod) => ({
    ...pod,
    spec: {
      ...pod.spec,
      volumes: [
        ...pod.spec.volumes,
        { name: 'api-access', projected: { defaultMode: 0o440, sources: [] } },
      ],
    },
  }));

  await expect(prepare()).rejects.toThrow(
    'Child pod differs from its original placement intent at: spec.volumes, spec.volumes.api-access.',
  );
});

test('a service-account mount on an offline child is rejected by field name', async () => {
  observeDriftedPod((pod) => {
    const container = pod.spec.containers[0];
    if (!container) {
      throw new Error('The fixture pod requires its runtime container.');
    }
    return {
      ...pod,
      spec: {
        ...pod.spec,
        containers: [
          {
            ...container,
            volumeMounts: [
              ...container.volumeMounts,
              {
                name: 'api-access',
                mountPath: '/var/run/secrets/kubernetes.io/serviceaccount',
              },
            ],
          },
        ],
      },
    };
  });

  await expect(prepare()).rejects.toThrow('spec.containers[0].volumeMounts');
});

test('a policy whose observed UID changes is rejected', async () => {
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    if (line.includes('proxy/configz')) {
      return kubectl({ kubeletconfig: { podPidsLimit: 192 } });
    }
    if (line.includes('get networkpolicy')) {
      return kubectl({
        ...currentPolicy(),
        metadata: { ...currentPolicy().metadata, uid: randomUUID() },
      });
    }
    return kubectl(observedPod());
  });

  await expect(prepare()).rejects.toThrow('Child network policy UID changed');
});

test.each([192, '192'])('the node configz accepts exactly %s pids', async (value) => {
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({ kubeletconfig: { podPidsLimit: value } }),
  });

  await expect(
    verifyChildNodePids(config, { node: { name: 'node-a', uid: nodeUid }, journal }),
  ).resolves.toStrictEqual({
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 192,
  });
});

test.each(['max', 191, 0, undefined])('the node configz refuses %s pids', async (value) => {
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({ kubeletconfig: { podPidsLimit: value } }),
  });

  await expect(
    verifyChildNodePids(config, { node: { name: 'node-a', uid: nodeUid }, journal }),
  ).rejects.toThrow('pod-max-pids=192');
  const refused = [...host.facts.entries()].find(([path]) =>
    path.startsWith(join(journal, 'node-pids-refused-')),
  );
  expect(refused?.[1]).toStrictEqual({
    node_name: 'node-a',
    observed_pod_pids_limit: value ?? null,
    observed_at: now,
  });
});

test.each([128, '128'])('the inspector node configz accepts exactly %s pids', async (value) => {
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({ kubeletconfig: { podPidsLimit: value } }),
  });

  await expect(
    verifyChildNodePids(config, { node: { name: 'node-a', uid: nodeUid }, journal, expected: 128 }),
  ).resolves.toStrictEqual({
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 128,
  });
});

test('the configz limit is per kind: 128 refuses 192 and 192 refuses 128', async () => {
  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({ kubeletconfig: { podPidsLimit: 192 } }),
  });
  await expect(
    verifyChildNodePids(config, { node: { name: 'node-a', uid: nodeUid }, journal, expected: 128 }),
  ).rejects.toThrow('pod-max-pids=128');

  host.kubectl.mockResolvedValue({
    stdout: JSON.stringify({ kubeletconfig: { podPidsLimit: 128 } }),
  });
  await expect(
    verifyChildNodePids(config, { node: { name: 'node-a', uid: nodeUid }, journal, expected: 192 }),
  ).rejects.toThrow('pod-max-pids=192');
});

test('a node that refuses the pid limit never receives the invocation', async () => {
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('proxy/configz')) {
      return kubectl({ kubeletconfig: { podPidsLimit: 191 } });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    if (line.includes('get pod')) {
      return kubectl(observedPod());
    }
    return kubectl(currentPolicy());
  });

  await expect(prepare()).rejects.toThrow('pod-max-pids=192');
  expect(host.control).toHaveBeenCalledWith(
    config,
    expect.objectContaining({
      protocol: 'controller_child_v1',
      operation: 'stop',
      identity: {
        namespace,
        name,
        uid: podUid,
        node_name: 'node-a',
        node_uid: nodeUid,
        policy_uid: policyUid,
        pod_pids_limit: 192,
      },
    }),
  );
});

test('the stop proof deletes the policy and records it absent', async () => {
  const prepared = await prepare();

  await expect(stopChildPod(config, prepared)).resolves.toStrictEqual({
    identity: {
      namespace,
      name,
      uid: podUid,
      node_name: 'node-a',
      node_uid: nodeUid,
      policy_uid: policyUid,
      pod_pids_limit: 192,
    },
    node_runtime_absent: true,
    policy_absent: true,
    observed_at: now,
  });
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toStrictEqual({
    identity: {
      namespace,
      name,
      uid: podUid,
      node_name: 'node-a',
      node_uid: nodeUid,
      policy_uid: policyUid,
      pod_pids_limit: 192,
    },
    node_runtime_absent: true,
    policy_absent: true,
    observed_at: now,
  });
  expect(host.facts.get(join(journal, 'workspace-released.json'))).toBeUndefined();
});

test('an unconfirmed stop retains the journal without a stop proof', async () => {
  host.control.mockRejectedValue(new Error('Runtime stop is unconfirmed.'));
  const prepared = await prepare();

  await expect(stopChildPod(config, prepared)).rejects.toThrow('Runtime stop is unconfirmed.');
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toBeUndefined();
});

test('a missing journal proves the deterministic pod and policy absent', async () => {
  host.kubectl.mockResolvedValue({ stdout: '' });

  await expect(childHostProof(config, unit)).resolves.toStrictEqual({
    kind: 'pod',
    protocol: 'controller_child_pod_v1',
    unit,
    pods: [],
    node_runtime_absent: true,
    workspace_absent: true,
    observed_at: now,
  });
});

test('an unjournaled pod is rejected instead of adopted, naming its journal', async () => {
  host.kubectl.mockImplementation((_config, args) =>
    args.join(' ').includes('get pod') ? kubectl(observedPod()) : Promise.resolve({ stdout: '' }),
  );

  await expect(childHostProof(config, unit)).rejects.toThrow(
    /Child pod, policy or access remains without its original journal\. Journal: \/var\/lib\/malm-controller\/children\/malm-report-.*Operator action:/u,
  );
});

test('a recorded stop proof is reused without a second stop', async () => {
  const prepared = await prepare();
  host.facts.set(join(prepared.journal, 'pod-stopped.json'), childStopProof(prepared));

  const proof = await childHostProof(config, unit);
  expect(proof.pods).toStrictEqual([
    {
      namespace,
      name,
      uid: podUid,
      node_name: 'node-a',
      node_uid: nodeUid,
      policy_uid: policyUid,
      pod_pids_limit: 192,
    },
  ]);
  expect(host.control).not.toHaveBeenCalled();
});
