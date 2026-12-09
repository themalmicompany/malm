import { afterAll, expect, test, vi } from 'vitest';
import { ApiError } from '@malm/contracts';
import { openDatabase } from '../../../../database/connection.ts';
import { createObjectStore } from '@malm/object-storage';
import { controllerExecutionActionSchema } from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';

const host = vi.hoisted(() => ({
  readControllerActionWork: vi.fn(),
  pinnedControllerRuntime: vi.fn(),
  readControllerReportPage: vi.fn(),
  handleControllerReportFailure: vi.fn(),
}));

vi.mock('node:fs/promises', async () => {
  const { runtimeHostFileSystem } = await import('../runtime-host.fixture.ts');
  return runtimeHostFileSystem();
});
vi.mock('../actions/ownership.ts', () => ({
  readControllerActionWork: host.readControllerActionWork,
}));
vi.mock('../actions/report.ts', () => ({
  controllerReportKey: vi.fn(),
  handleControllerReportFailure: host.handleControllerReportFailure,
}));
vi.mock('../actions/report-pages.ts', () => ({
  acknowledgeControllerReportPage: vi.fn(),
  grantControllerReportTransfer: vi.fn(),
  readControllerReportPage: host.readControllerReportPage,
}));
vi.mock('../actions/report-commit.ts', () => ({
  commitControllerReport: vi.fn(),
  grantControllerReportEvidenceTransfer: vi.fn(),
  readControllerReportJudgeFailures: vi.fn(),
  readControllerReportSummary: vi.fn(),
}));
vi.mock('../release.ts', () => ({ pinnedControllerRuntime: host.pinnedControllerRuntime }));

import { runControllerReport } from './main.ts';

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
const pool = openDatabase(config.CONTROLLER_DATABASE_URL);
const store = createObjectStore({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  accessKeyId: config.S3_ACCESS_KEY_ID,
  secretAccessKey: config.S3_SECRET_ACCESS_KEY,
});

const scope = {
  org_id: '10000000-0000-4000-8000-000000000001',
  evaluation_id: '10000000-0000-4000-8000-000000000002',
  execution_id: '10000000-0000-4000-8000-000000000003',
  request_id: '10000000-0000-4000-8000-000000000004',
  controller_id: '10000000-0000-4000-8000-000000000005',
  action_revision: 1,
};
const action = controllerExecutionActionSchema.parse({
  protocol: 'controller_execution_action_v1',
  scope,
  phase: 'report',
  state: 'claimed',
  artifact_sha256: 'a'.repeat(64),
  resources: {
    concurrency: 1,
    cpu_millis: 500,
    memory_mib: 768,
    disk_mib: 128,
    pids: 192,
    timeout_seconds: 0,
    model_calls: 0,
    model_tokens: 0,
  },
  lease_expires_at: new Date(Date.now() + 120000).toISOString(),
  report: {
    before_ordinal: 0,
    head: null,
    final_checkpoint: null,
    entries: 0,
    bytes: 0,
    operations: 0,
    inflight: null,
  },
});
afterAll(async () => {
  store.close();
  await pool.$client.end();
});

// Kept (FOUND-287): settlement itself is proven on PostgreSQL in controller-ownership, but only this
// test fails if runControllerReport stops handing its failures to the settlement handler.
test('routes a report failure through the settlement handler', async () => {
  const error = new ApiError(
    409,
    'TRIAL_CHECKPOINT_UNAVAILABLE',
    'Verified trial evidence is unavailable.',
  );
  host.readControllerActionWork.mockResolvedValueOnce({ controller_action: action });
  host.pinnedControllerRuntime.mockResolvedValueOnce({ runtime: {} });
  host.readControllerReportPage.mockRejectedValueOnce(error);
  await expect(
    runControllerReport({ config, pool, store, action, signal: new AbortController().signal }),
  ).rejects.toBe(error);
  expect(host.handleControllerReportFailure).toHaveBeenCalledWith(pool, scope, error);
});
