import { MTEST_LINEAR_DOCUMENT_SHA256, MTEST_LINEAR_QUERY_VERSION } from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../../apps/api/src/evals/executions/controller/config.schema.ts';

/** Settings for the observation suite's rehearsal controller. */
export const observationControllerConfig = (
  stateDirectory: string,
  keysFile: string,
  runtimeSha256: string,
) =>
  executionControllerConfigSchema.parse({
    CONTROLLER_STATE_DIRECTORY: stateDirectory,
    CONTROLLER_ID: '62000000-0000-4000-8000-000000000001',
    CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
    CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
    CONTROLLER_RUNTIME_SHA256: runtimeSha256,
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
    CONNECTION_KEYS_FILE: keysFile,
    CONTROLLER_ADMISSION_ENABLED: '0',
    S3_ENDPOINT: 'http://127.0.0.1:8333',
    S3_REGION: 'test',
    S3_BUCKET: 'test',
    S3_ACCESS_KEY_ID: 'fixture-access-key',
    S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
  });

/** The Linear inspector's stdout for one synthetic MTEST issue. */
export const linearSnapshotOutput = (issueId: string) =>
  JSON.stringify({
    protocol: 'linear_mtest_snapshot_v1',
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    observed_at: new Date().toISOString(),
    issue: {
      id: issueId,
      identifier: 'MTEST-1',
      title: 'Synthetic MTEST-1',
      description: null,
      priority: 2,
      archivedAt: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      state: null,
      assignee: null,
      team: { id: '8066a00e-557a-4129-a436-f8ad34403d71', key: 'MTEST' },
      project: {
        id: '41a87a92-1d03-4d04-ba96-1972e9a877e7',
        name: '[TEST ONLY] Malm Evaluation Sandbox',
      },
      labels: [],
    },
  });
