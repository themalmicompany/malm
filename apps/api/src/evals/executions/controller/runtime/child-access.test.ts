import { expect, test, vi } from 'vitest';
import { executionControllerConfigSchema } from '../config.schema.ts';
import type { controllerKubectl } from '../control.ts';

const host = vi.hoisted(() => ({
  kubectl: vi.fn<(...args: Parameters<typeof controllerKubectl>) => unknown>(),
}));

vi.mock('../state.ts', () => ({
  optionalControllerFact: vi.fn(() => Promise.resolve(null)),
  saveControllerFact: vi.fn(() => Promise.resolve()),
}));
vi.mock('../control.ts', () => ({ controllerKubectl: host.kubectl }));

const { deleteOwnedResource } = await import('./child-access.ts');

const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture@127.0.0.1:1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/controller/runtime',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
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

test('a forbidden delete fails at once and names the missing permission', async () => {
  host.kubectl.mockRejectedValueOnce(
    Object.assign(new Error('Command failed'), {
      stderr:
        'Error from server (Forbidden): serviceaccounts "child-a" is forbidden: User "system:serviceaccount:malm:malm-controller" cannot delete resource "serviceaccounts" in API group "" in the namespace "malm-trials"',
    }),
  );

  await expect(
    deleteOwnedResource(config, '/journal', {
      kind: 'serviceaccount',
      namespace: 'malm-trials',
      name: 'child-a',
      uid: 'uid-1',
    }),
  ).rejects.toMatchObject({
    name: 'ChildPodError',
    code: 'CHILD_RESOURCE_DELETE_FORBIDDEN',
    message:
      'The controller is not allowed to delete the child serviceaccount child-a: its Kubernetes role lacks the delete verb on serviceaccounts. Journal: /journal. Operator action: upgrade the server (malm server up) so the chart grants the controller that permission, then retry.',
  });
  // No observation poll follows the refusal.
  expect(host.kubectl).toHaveBeenCalledTimes(1);
});
