import { expect, test, vi } from 'vitest';
import { executionControllerConfigSchema } from '../config.schema.ts';

const host = vi.hoisted(() => ({
  save: vi.fn(),
  create: vi.fn(),
}));
vi.mock('../state.ts', () => ({
  optionalControllerFact: vi.fn(),
  readControllerFact: vi.fn(),
  saveControllerFact: host.save,
}));
vi.mock('../control.ts', () => ({
  controllerKubectl: vi.fn(),
  controllerKubectlArgs: () => [],
  controllerKubernetesKubeconfig: () => '/private/kubeconfig',
  kubernetesControl: vi.fn(),
}));
vi.mock('./compute-access.ts', () => ({
  createComputeResource: host.create,
  ownedComputeUid: vi.fn(),
}));

import { preparePreparationPod } from './child-pod.ts';

const unit = 'malm-preparation-' + 'a'.repeat(32);
const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture@127.0.0.1:1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/controller/runtime',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
  CONTROLLER_COMPUTE_IMAGE: 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_PREPARATION_NAMESPACE: 'malm-preparation',
  CONTROLLER_PREPARATION_COORDINATOR: 'malm-preparation-coordinator',
  CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
  CONTROLLER_PYTHON: '/usr/bin/python3',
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

test('an unset registry endpoint refuses before any preparation pod exists', async () => {
  await expect(
    preparePreparationPod(
      config,
      {
        unit,
        directory: '/var/lib/malm/work/preparation',
        diskMiB: 8192,
        cpuMillis: 1750,
        memoryMiB: 1536,
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'PREPARATION_POD_REGISTRY_UNCONFIGURED' });
  expect(host.save.mock.calls).toStrictEqual([]);
  expect(host.create.mock.calls).toStrictEqual([]);
});
