import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as Control from '../control.ts';
import { host } from './child-pod-host.fixture.ts';
import { ChildPodError } from './child-access.ts';
import {
  config,
  currentIntent,
  environmentPod,
  image,
  intentId,
  journal,
  kubectl,
  name,
  namespace,
  nodeUid,
  now,
  observedPod,
  podUid,
  policyUid,
  prepare,
  prepareIntent,
  resetChildPodHost,
  unit,
} from './child-pod.fixture.ts';
import { childHostProof } from './child-pod.ts';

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

test('recovery discards objects whose create reply was lost, by their intent label', async () => {
  // The environment created the policy and pod, then the controller restarted before
  // journaling either UID: only the intent names them.
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  host.kubectl.mockResolvedValue({ stdout: '' });

  await expect(childHostProof(config, unit)).resolves.toMatchObject({ pods: [] });
  expect(host.child.discard).toHaveBeenCalledWith(config, {
    pod: environmentPod(intentId),
    journal,
  });
  expect(host.kubectl.mock.calls.some(([, args]) => args.join(' ').includes('delete'))).toBe(false);
});

test('recovery discards a pod that was never verified', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  host.facts.set(join(journal, 'networkpolicy-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: policyUid,
  });
  host.facts.set(join(journal, 'pod-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: podUid,
  });
  host.kubectl.mockResolvedValue({ stdout: '' });

  await expect(childHostProof(config, unit)).resolves.toMatchObject({
    pods: [],
  });
  expect(host.child.discard).toHaveBeenCalledWith(config, {
    pod: environmentPod(intentId),
    journal,
  });
  // The environment deletes by label and UID; the controller's own kubectl delete is unused.
  expect(host.kubectl.mock.calls.some(([, args]) => args.join(' ').includes('delete'))).toBe(false);
  expect(host.control).not.toHaveBeenCalled();
});

test('a foreign object at the name is never adopted by recovery', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  host.child.discard.mockResolvedValue({ foreign_uids: [podUid] });
  host.kubectl.mockImplementation((_config, args) =>
    args.join(' ').includes('get pod') ? kubectl(observedPod()) : Promise.resolve({ stdout: '' }),
  );

  await expect(childHostProof(config, unit)).rejects.toThrow(
    'Child pod, policy or access remains without its original journal.',
  );
  expect(host.control).not.toHaveBeenCalled();
});

test('aborting placement discards the pod without node evidence', async () => {
  const controller = new AbortController();
  host.child.place.mockImplementation(() => {
    controller.abort();
    return Promise.reject(new Error('The helper was killed by the abort.'));
  });

  await expect(prepare(controller.signal)).rejects.toThrow();
  const intent = currentIntent();
  expect(host.child.discard).toHaveBeenCalledWith(config, {
    pod: environmentPod(intent),
    journal,
  });
  expect(host.facts.get(join(journal, 'node-pids.json'))).toBeUndefined();
  expect(host.control).not.toHaveBeenCalled();
});

test('a placement timeout discards the pending pod', async () => {
  host.child.place.mockRejectedValue(
    new ChildPodError(
      'CHILD_POD_PLACEMENT_UNCONFIRMED',
      'child pod placement is unconfirmed; the pod never received its invocation.',
    ),
  );

  await expect(prepare()).rejects.toThrow('child pod placement is unconfirmed');
  expect(host.child.discard).toHaveBeenCalledTimes(1);
  expect(host.control).not.toHaveBeenCalled();
});

test('a retry archives the stopped attempt instead of overwriting its intent', async () => {
  const oldIntent = prepareIntent('90000000-0000-4000-8000-000000000001');
  host.facts.set(join(journal, 'intent.json'), oldIntent);
  host.facts.set(join(journal, 'networkpolicy-created.json'), {
    namespace,
    name,
    intent_id: oldIntent.intent_id,
    uid: policyUid,
  });
  host.facts.set(join(journal, 'pod-created.json'), {
    namespace,
    name,
    intent_id: oldIntent.intent_id,
    uid: podUid,
  });
  host.facts.set(join(journal, 'pod-stopped.json'), {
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

  const prepared = await prepare();

  expect(prepared.intent_id).not.toBe(oldIntent.intent_id);
  expect(host.rename).toHaveBeenCalledWith(
    join(journal, 'intent.json'),
    join(journal, 'attempts', oldIntent.intent_id, 'intent.json'),
  );
  // The attempt marker moves last so a crash mid-archive keeps the attempt visible.
  expect(host.rename.mock.calls.at(-1)).toStrictEqual([
    join(journal, 'intent.json'),
    join(journal, 'attempts', oldIntent.intent_id, 'intent.json'),
  ]);
  expect(host.control).not.toHaveBeenCalled();
});

test('a crash mid-archive leaves the stop proof before the attempt marker moves', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  host.facts.set(join(journal, 'pod-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: podUid,
  });
  host.facts.set(join(journal, 'pod-stopped.json'), {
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

  await prepare();

  // Pod-stopped moves second-to-last and intent last, so a crash between them can
  // never leave an attempt that still looks live.
  expect(host.rename.mock.calls.at(-2)).toStrictEqual([
    join(journal, 'pod-stopped.json'),
    join(journal, 'attempts', intentId, 'pod-stopped.json'),
  ]);
  expect(host.rename.mock.calls.at(-1)).toStrictEqual([
    join(journal, 'intent.json'),
    join(journal, 'attempts', intentId, 'intent.json'),
  ]);
});

test('an image change on retry is accepted once the earlier attempt is proven stopped', async () => {
  const oldIntent = prepareIntent('90000000-0000-4000-8000-000000000001');
  host.facts.set(join(journal, 'intent.json'), {
    ...oldIntent,
    image: 'registry.example/malm/eval/compute@sha256:' + 'f'.repeat(64),
  });
  host.facts.set(join(journal, 'pod-created.json'), {
    namespace,
    name,
    intent_id: oldIntent.intent_id,
    uid: podUid,
  });
  host.facts.set(join(journal, 'pod-stopped.json'), {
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

  const prepared = await prepare();

  expect(prepared.intent_id).not.toBe(oldIntent.intent_id);
  expect(host.facts.get(join(journal, 'intent.json'))).toMatchObject({ image });
});

test('a changed bound still raises the intent conflict', async () => {
  host.facts.set(join(journal, 'intent.json'), {
    ...prepareIntent('90000000-0000-4000-8000-000000000001'),
    disk_mib: 64,
  });

  await expect(prepare()).rejects.toThrow(
    'Child intent differs from this exact unit, bound and artifact.',
  );
  expect(host.control).not.toHaveBeenCalled();
});

test('a pod the cluster cannot schedule is reported unschedulable and discarded', async () => {
  host.child.place.mockRejectedValue(
    new ChildPodError(
      'CHILD_POD_UNSCHEDULABLE',
      'child pod placement is unconfirmed; the pod never received its invocation.',
    ),
  );

  await expect(prepare()).rejects.toMatchObject({ code: 'CHILD_POD_UNSCHEDULABLE' });
  expect(host.child.discard).toHaveBeenCalledTimes(1);
});
