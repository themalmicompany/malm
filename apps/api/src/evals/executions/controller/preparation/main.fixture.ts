import { expect, vi } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { openDatabase } from '../../../../database/connection.ts';
import { createObjectStore } from '@malm/object-storage';
import {
  controllerExecutionActionSchema,
  controllerPreparationRequest,
  controllerPreparationResources,
  evalConfigSchema,
  preparationOptionsFromRequest,
} from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';
import { ControllerOperationError } from '../diagnostics.ts';
import { host } from './main-host.fixture.ts';

export const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  evaluation_id: '10000000-0000-4000-8000-000000000002',
  execution_id: '10000000-0000-4000-8000-000000000003',
  request_id: '10000000-0000-4000-8000-000000000004',
  controller_id: '10000000-0000-4000-8000-000000000005',
  action_revision: 1,
};
export const artifact = 'a'.repeat(64);
export const unit = 'malm-preparation-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
export const namespace = 'malm-preparation';
export const name = 'preparation-' + 'b'.repeat(32);
export const config = executionControllerConfigSchema.parse({
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: scope.controller_id,
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: artifact,
  CONTROLLER_COMPUTE_IMAGE: 'registry.example/malm/eval/compute@sha256:' + 'c'.repeat(64),
  CONTROLLER_PREPARATION_NAMESPACE: namespace,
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
export const evalConfig = evalConfigSchema.parse({
  name: 'Preparation fixture',
  evaluation_id: scope.evaluation_id,
  company: {
    id: 'malm',
    name: 'Malm',
    logo_url: 'https://example.com/logo.svg',
    product: { id: 'mtest', name: 'MTEST' },
  },
  source: { kind: 'npm', package: 'example', version: '1.0.0' },
  interface: { kind: 'cli', command: 'example' },
  env: { EXAMPLE_API_KEY: { kind: 'env', from_env: 'EXAMPLE_API_KEY' } },
  agents: [
    {
      kind: 'codex',
      model: 'gpt-5.5',
      auth: { kind: 'api-key', key_env: 'EXAMPLE_API_KEY' },
    },
  ],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [
    {
      id: 'update',
      prompt: 'Update MTEST-1.',
      requirements: [
        {
          id: 'help',
          kind: 'cli',
          match: { any_of: [{ prefix: ['example', '--help'] }] },
          expect: { exit_code: 0 },
        },
      ],
    },
  ],
});
export const action = controllerExecutionActionSchema.parse({
  protocol: 'controller_execution_action_v1',
  scope,
  phase: 'preparation',
  state: 'claimed',
  artifact_sha256: artifact,
  resources: controllerPreparationResources,
  lease_expires_at: new Date().toISOString(),
});
export const pool = openDatabase('postgresql://malm_controller:fixture@127.0.0.1:1/malm');
export const store = createObjectStore({
  endpoint: 'http://127.0.0.1:8333',
  region: 'test',
  accessKeyId: 'fixture-access-key',
  secretAccessKey: 'fixture-storage-password',
});
export const podHost = {
  kind: 'pod' as const,
  protocol: 'controller_preparation_pod_v1' as const,
  unit,
  namespace,
  name,
  uid: 'pod-uid',
  pod_absent: true as const,
  observed_at: new Date().toISOString(),
};
export const inputSha256 = 'd'.repeat(64);
export const preparationSha256 = canonicalJson(
  toJsonValue(
    preparationOptionsFromRequest(
      controllerPreparationRequest(scope, evalConfig, inputSha256, controllerPreparationResources),
    ),
  ),
).hash;
export const work = (requestSha256?: string) => ({
  prepared_image: null,
  controller_action: { ...action, ...(requestSha256 ? { request_sha256: requestSha256 } : {}) },
  config: evalConfig,
  input_manifest: { sha256: inputSha256 },
  eligible: true,
});

/** Every test starts from a claimed, eligible grant with no recorded facts. */
export const resetHost = () => {
  vi.clearAllMocks();
  host.readWork.mockResolvedValue(work());
  host.pinnedRuntime.mockResolvedValue({ runtime: config, manifest: { files: {} } });
  host.optionalFact.mockResolvedValue(null);
  host.findReusable.mockResolvedValue(null);
  host.saveFact.mockResolvedValue(undefined);
  host.credentials.mockResolvedValue({ environment: { TARGET_TOKEN: 'value' }, policy: [] });
  host.validateArchive.mockResolvedValue(undefined);
  host.fail.mockResolvedValue('failed');
  host.mkdir.mockResolvedValue(undefined);
  host.stage.mockResolvedValue(undefined);
  host.renew.mockResolvedValue(true);
  host.lstat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
};

/** The one private diagnostic a failed preparation reports, compared in full. */
export const diagnostic = () => {
  expect(host.reportError).toHaveBeenCalledTimes(1);
  const [, reported, reportedScope, event] = host.reportError.mock.calls[0] ?? [];
  expect(reportedScope).toStrictEqual(scope);
  expect(event).toBe('controller_preparation_failed');
  const error = reported instanceof ControllerOperationError ? reported : undefined;
  return { name: error?.name, code: error?.code, message: error?.message, cause: error?.cause };
};
