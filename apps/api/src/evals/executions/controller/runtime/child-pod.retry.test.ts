import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as Control from '../control.ts';
import { host } from './child-pod-host.fixture.ts';
import {
  config,
  currentPolicy,
  image,
  intentId,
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

test('recovery deletes a policy whose pod was never created', async () => {
  host.facts.set(join(journal, 'intent.json'), prepareIntent(intentId));
  host.facts.set(join(journal, 'networkpolicy-created.json'), {
    namespace,
    name,
    intent_id: intentId,
    uid: policyUid,
  });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('delete')) {
      host.facts.set(join(journal, 'networkpolicy-created.json'), undefined);
      return Promise.resolve({ stdout: '' });
    }
    return Promise.resolve({ stdout: '' });
  });

  await expect(childHostProof(config, unit)).resolves.toMatchObject({ pods: [] });
  expect(host.facts.get(join(journal, 'networkpolicy-deleted.json'))).toStrictEqual({
    name,
    uid: policyUid,
    absent: true,
    observed_at: now,
  });
  const deleted = host.kubectl.mock.calls.some(([, args]) =>
    args
      .join(' ')
      .includes(
        'delete --raw /apis/networking.k8s.io/v1/namespaces/malm-rehearsal/networkpolicies/' + name,
      ),
  );
  expect(deleted).toBe(true);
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
  host.kubectl.mockImplementation((_config, args) =>
    args.join(' ').includes('delete')
      ? Promise.resolve({ stdout: '' })
      : Promise.resolve({ stdout: '' }),
  );

  await expect(childHostProof(config, unit)).resolves.toMatchObject({
    pods: [],
  });
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toStrictEqual({
    name,
    uid: podUid,
    absent: true,
    observed_at: now,
  });
  expect(host.facts.get(join(journal, 'networkpolicy-deleted.json'))).toStrictEqual({
    name,
    uid: policyUid,
    absent: true,
    observed_at: now,
  });
});

test('aborting placement discards the pod without node evidence', async () => {
  const controller = new AbortController();
  const unscheduled = observedPod({ spec: { ...observedPod().spec, nodeName: undefined } });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    if (line.includes('proxy/configz')) {
      return kubectl({ kubeletconfig: { podPidsLimit: 192 } });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    if (line.includes('get pod')) {
      controller.abort();
      return kubectl(unscheduled);
    }
    if (line.includes('get networkpolicy')) {
      return kubectl(currentPolicy());
    }
    return Promise.resolve({ stdout: '' });
  });

  await expect(prepare(controller.signal)).rejects.toThrow();
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toStrictEqual({
    name,
    uid: podUid,
    absent: true,
    observed_at: now,
  });
});

test('a placement timeout discards the pending pod', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'], now: new Date(now) });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    if (line.includes('get pod')) {
      return kubectl(observedPod({ spec: { ...observedPod().spec, nodeName: undefined } }));
    }
    if (line.includes('get networkpolicy')) {
      return kubectl(currentPolicy());
    }
    return Promise.resolve({ stdout: '' });
  });

  const promise = prepare();
  await vi.advanceTimersByTimeAsync(121000);
  await expect(promise).rejects.toThrow('Child pod placement is unconfirmed');
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toMatchObject({
    name,
    uid: podUid,
    absent: true,
  });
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
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'], now: new Date(now) });
  host.kubectl.mockImplementation((_config, args) => {
    const line = args.join(' ');
    if (line.includes('--ignore-not-found') || line.includes('delete')) {
      return Promise.resolve({ stdout: '' });
    }
    if (line.includes('get node')) {
      return kubectl(node);
    }
    if (line.includes('get pod')) {
      return kubectl(
        observedPod({
          spec: { ...observedPod().spec, nodeName: undefined },
          status: {
            phase: 'Pending',
            conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable' }],
          },
        }),
      );
    }
    if (line.includes('get networkpolicy')) {
      return kubectl(currentPolicy());
    }
    return Promise.resolve({ stdout: '' });
  });

  const promise = prepare();
  await Promise.all([
    expect(promise).rejects.toMatchObject({ code: 'CHILD_POD_UNSCHEDULABLE' }),
    vi.advanceTimersByTimeAsync(121000),
  ]);
  expect(host.facts.get(join(journal, 'pod-deleted.json'))).toMatchObject({
    name,
    uid: podUid,
    absent: true,
  });
});
