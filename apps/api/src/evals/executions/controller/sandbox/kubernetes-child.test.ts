import { chmod, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { kubernetesChild } from './kubernetes-child.ts';

let root = '';
const pod = {
  namespace: 'malm-rehearsal',
  name: 'child-' + 'd'.repeat(32),
  intent_id: '60000000-0000-4000-8000-000000000002',
  image: 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64),
  profile: 'offline' as const,
  directory: '/var/lib/malm-controller/reports/unit',
};

/** A stand-in for the sealed helper: it records its request and answers as told. */
const helper = async (body: string) => {
  const script = join(root, 'helper.sh');
  await writeFile(script, '#!/bin/sh\ncat > "$0.request"\n' + body + '\n');
  await chmod(script, 0o700);
  return executionControllerConfigSchema.parse({
    CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
    CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
    CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
    CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
    CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
    CONTROLLER_COMPUTE_IMAGE: pod.image,
    CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
    CONTROLLER_PYTHON: script,
    CONTROLLER_KUBECONFIG: '/private/kubeconfig',
    CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
    CONTROLLER_CHILD_HOME: '/private/home',
    CONTROLLER_REHEARSAL: '1',
    CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
    CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
    CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
    CONTROLLER_ADMISSION_ENABLED: '0',
    S3_ENDPOINT: 'http://127.0.0.1:8333',
    S3_REGION: 'test',
    S3_BUCKET: 'test',
    S3_ACCESS_KEY_ID: 'fixture-access-key',
    S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
  });
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'kubernetes-child-'));
});

test('a request names the pod scope and its operation fields only', async () => {
  const config = await helper(`echo '{"staged_bytes":3}'`);

  await expect(
    kubernetesChild.stage(
      config,
      { pod, journal: root, uid: '60000000-0000-4000-8000-000000000003' },
      new AbortController().signal,
    ),
  ).resolves.toStrictEqual({ staged_bytes: 3 });
  expect(JSON.parse(await readFile(join(root, 'helper.sh.request'), 'utf8'))).toStrictEqual({
    protocol: 'controller_child_v1',
    kubeconfig: '/private/kubeconfig',
    pod,
    operation: 'stage',
    uid: '60000000-0000-4000-8000-000000000003',
  });
});

test("the environment's stable code reaches the caller and its stderr is journaled", async () => {
  const config = await helper(
    `echo 'Traceback (most recent call last):' >&2
echo 'RuntimeError: CHILD_POD_UNSCHEDULABLE: child pod placement is unconfirmed; the pod never received its invocation.' >&2
exit 1`,
  );

  await expect(
    kubernetesChild.place(config, { pod, journal: root }, new AbortController().signal),
  ).rejects.toMatchObject({
    name: 'ChildPodError',
    code: 'CHILD_POD_UNSCHEDULABLE',
  });
  await expect(
    kubernetesChild.place(config, { pod, journal: root }, new AbortController().signal),
  ).rejects.toThrow('inspect the child node pool');
  const journaled = (await readdir(root)).filter((name) => name.startsWith('helper-'));
  expect(journaled).toHaveLength(2);
});

test('any other helper failure keeps a generic code and never echoes its output', async () => {
  const config = await helper(`echo 'ValueError: token=fixture-secret' >&2; exit 1`);

  const failure: unknown = await kubernetesChild
    .discard(config, { pod, journal: root })
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({ code: 'CHILD_POD_COORDINATION_FAILED' });
  expect(String(failure)).not.toContain('fixture-secret');
});
