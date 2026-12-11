import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type * as Control from '../control.ts';
import { host } from './child-pod-host.fixture.ts';
import {
  childStopProof,
  config,
  intentId,
  journal,
  kubectl,
  name,
  namespace,
  nodeUid,
  now,
  podUid,
  policyUid,
  prepare,
  prepareIntent,
  resetChildPodHost,
  unit,
} from './child-pod.fixture.ts';
import { childHostProof, stopChildPod } from './child-pod.ts';

vi.mock('../control.ts', async (importOriginal) => {
  const { host: double } = await import('./child-pod-host.fixture.ts');
  return {
    ...(await importOriginal<typeof Control>()),
    controllerKubectl: double.kubectl,
    kubernetesControl: double.control,
  };
});
vi.mock('../sandbox/kubernetes-child.ts', async () =>
  (await import('./child-pod-host.fixture.ts')).kubernetesChildDouble(),
);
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

test('confirm-only recovery stops a crash-orphaned report pod with its full stop proof', async () => {
  host.control.mockClear();
  await prepare();

  // The controller died after node-pids.json and before pod-stopped.json.
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toBeUndefined();

  await expect(childHostProof(config, unit)).resolves.toMatchObject({
    pods: [
      {
        namespace,
        name,
        uid: podUid,
        node_name: 'node-a',
        node_uid: nodeUid,
        policy_uid: policyUid,
        pod_pids_limit: 192,
      },
    ],
  });
  expect(host.control).toHaveBeenCalledTimes(1);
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
});

test('recovery refuses pid evidence that differs from what the entry requires', async () => {
  host.control.mockClear();
  await prepare();
  host.facts.set(join(journal, 'node-pids.json'), {
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 128,
  });

  await expect(childHostProof(config, unit)).rejects.toMatchObject({
    code: 'CHILD_POD_PIDS_MISMATCH',
  });
  expect(host.control).not.toHaveBeenCalled();
});

test('confirm-only recovery stops a crash-orphaned saved-grade pod at concurrency 1', async () => {
  const gradeUnit = 'malm-saved-grade-' + 'c'.repeat(32);
  const gradeJournal = join('/var/lib/malm-controller', 'children', gradeUnit);
  host.facts.set(join(gradeJournal, 'intent.json'), {
    ...prepareIntent(intentId),
    unit: gradeUnit,
    entry: 'controller-grade.js',
  });
  host.facts.set(join(gradeJournal, 'pod-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: podUid,
  });
  host.facts.set(join(gradeJournal, 'networkpolicy-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: policyUid,
  });
  host.facts.set(join(gradeJournal, 'node-pids.json'), {
    node_name: 'node-a',
    node_uid: nodeUid,
    pod_pids_limit: 192,
  });

  await expect(childHostProof(config, gradeUnit, [gradeUnit])).resolves.toMatchObject({
    unit: gradeUnit,
    pods: [{ uid: podUid, policy_uid: policyUid }],
  });
  expect(host.control).toHaveBeenCalledTimes(1);
  expect(host.facts.get(join(gradeJournal, 'pod-stopped.json'))).toMatchObject({
    identity: { uid: podUid },
    policy_absent: true,
  });
});

test('a retained pod is refused by every confirm and stop site', async () => {
  const prepared = await prepare();
  host.facts.set(join(journal, 'retained.json'), {
    reason: 'Child output differs from its declared SHA-256.',
    observed_at: now,
  });
  host.control.mockClear();

  await expect(childHostProof(config, unit)).rejects.toThrow(
    /Child pod .+ was retained at .+\. Journal: .+\. Operator action: .+delete --raw '\/api\/v1\/namespaces\/[^']+\/pods\/[^']+' -f -/u,
  );
  await expect(stopChildPod(config, prepared)).rejects.toMatchObject({
    code: 'CHILD_POD_RETAINED',
  });

  expect(host.control).not.toHaveBeenCalled();
  expect(host.facts.get(join(journal, 'pod-stopped.json'))).toBeUndefined();
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toBeUndefined();
});

test('confirm-only reuses a recorded stop proof', async () => {
  const prepared = await prepare();
  host.facts.set(join(prepared.journal, 'pod-stopped.json'), childStopProof(prepared));

  await expect(childHostProof(config, unit)).resolves.toMatchObject({
    pods: [
      {
        namespace,
        name,
        uid: podUid,
        node_name: 'node-a',
        node_uid: nodeUid,
        policy_uid: policyUid,
        pod_pids_limit: 192,
      },
    ],
  });
  expect(host.control).not.toHaveBeenCalled();
});

test('an online create whose response was lost is adopted through its journaled fence', async () => {
  const createId = randomUUID();
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId, 'online'));
  host.facts.set(join(journal, 'pod-requested.json'), {
    metadata: {
      namespace,
      name,
      labels: { 'malm.io/runtime-intent': intentId },
      annotations: { 'malm.io/runtime-create': createId },
    },
  });
  let present = true;
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('delete')) {
      present = false;
      return Promise.resolve({ stdout: '' });
    }
    if (!present) {
      return Promise.resolve({ stdout: '' });
    }
    return kubectl({
      metadata: {
        name,
        namespace,
        uid: podUid,
        labels: { 'malm.io/runtime-intent': intentId },
        annotations: { 'malm.io/runtime-create': createId },
      },
    });
  });

  await expect(childHostProof(config, unit)).resolves.toMatchObject({
    pods: [],
  });
  expect(host.facts.get(join(journal, 'pod-created.json'))).toStrictEqual({
    namespace,
    name,
    intent_id: intentId,
    uid: podUid,
  });
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toStrictEqual({
    name,
    uid: podUid,
    absent: true,
    observed_at: now,
  });
});

test('a foreign online create fence is never adopted', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId, 'online'));
  host.facts.set(join(journal, 'pod-requested.json'), {
    metadata: {
      namespace,
      name,
      labels: { 'malm.io/runtime-intent': intentId },
      annotations: { 'malm.io/runtime-create': randomUUID() },
    },
  });
  host.kubectl.mockImplementation((_config, args) =>
    args.join(' ').includes('get pod')
      ? kubectl({
          metadata: {
            name,
            namespace,
            uid: podUid,
            labels: { 'malm.io/runtime-intent': intentId },
            annotations: { 'malm.io/runtime-create': randomUUID() },
          },
        })
      : Promise.resolve({ stdout: '' }),
  );

  await expect(childHostProof(config, unit)).rejects.toThrow(
    'Child pod, policy or access remains without its original journal.',
  );
  expect(host.facts.get(join(journal, 'pod-created.json'))).toBeUndefined();
});
