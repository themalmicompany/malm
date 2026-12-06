import { executionControllerConfigSchema } from './config.schema.ts';

/** A valid controller configuration for tests; pass the values a test depends on. */
export const controllerConfig = (overrides: Record<string, string | string[]> = {}) =>
  executionControllerConfigSchema.parse({
    CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
    CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
    CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
    CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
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
    ...overrides,
  });
