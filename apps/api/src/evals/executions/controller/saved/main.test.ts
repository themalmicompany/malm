import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { openDatabase } from '../../../../database/connection.ts';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import { createObjectStore } from '@malm/object-storage';
import {
  controllerExecutionActionSchema,
  controllerSavedIdentity,
  controllerTrialCheckpointSchema,
} from '@malm/eval-contracts';
import { executionControllerConfigSchema } from '../config.schema.ts';

const host = vi.hoisted(() => ({
  readControllerSavedWork: vi.fn(),
  markControllerActionUncertain: vi.fn(),
  pinnedControllerRuntime: vi.fn(),
  childHostProof: vi.fn(),
  optionalControllerFact: vi.fn(),
  saveControllerFact: vi.fn(),
  stageControllerSavedFiles: vi.fn(),
  readControllerSavedMetadata: vi.fn(),
  grantControllerSavedGrade: vi.fn(),
  stageControllerObservation: vi.fn(),
  runBoundedChild: vi.fn(),
  closeControllerSavedGrade: vi.fn(),
  finishControllerSavedAction: vi.fn(),
  controllerModelCredential: vi.fn(),
  planControllerReviewer: vi.fn(),
  reportControllerError: vi.fn(),
  recoverUnstartedReviewer: vi.fn(),
  discardExhaustedReviewer: vi.fn(),
}));

vi.mock('node:fs/promises', async () => {
  const { runtimeHostFileSystem } = await import('../runtime-host.fixture.ts');
  return runtimeHostFileSystem();
});
vi.mock('../release.ts', () => ({ pinnedControllerRuntime: host.pinnedControllerRuntime }));
vi.mock('../diagnostics.ts', async (original) => ({
  ...(await original<typeof DiagnosticsModule>()),
  reportControllerError: host.reportControllerError,
}));
vi.mock('../model.ts', () => ({ controllerModelCredential: host.controllerModelCredential }));
vi.mock('../reviewers/runtime.ts', () => ({
  planControllerReviewer: host.planControllerReviewer,
  releaseSavedReviewer: vi.fn(),
  recoverUnstartedReviewer: host.recoverUnstartedReviewer,
  discardExhaustedReviewer: host.discardExhaustedReviewer,
  stopSavedReviewer: vi.fn(),
  recoverSavedReviewer: vi.fn(),
}));
vi.mock('../runtime/child-pod.ts', () => ({ childHostProof: host.childHostProof }));
vi.mock('../runtime/child.ts', () => ({
  runBoundedChild: host.runBoundedChild,
}));
vi.mock('../state.ts', () => ({
  optionalControllerFact: host.optionalControllerFact,
  saveControllerFact: host.saveControllerFact,
}));
vi.mock('./files.ts', () => ({
  controllerSavedStore: vi.fn(),
  stageControllerSavedFiles: host.stageControllerSavedFiles,
  uploadControllerSavedFile: vi.fn(),
}));
vi.mock('../../../results/controller-saved.ts', () => ({
  readControllerSavedMetadata: host.readControllerSavedMetadata,
  controllerSavedKey: vi.fn(() => 'saved/key'),
}));
vi.mock('../observation-grading.ts', () => ({
  stageControllerObservation: host.stageControllerObservation,
  verifyControllerObservation: vi.fn(),
}));
vi.mock('../actions/saved.ts', () => ({
  readControllerSavedWork: host.readControllerSavedWork,
  grantControllerSavedTransfer: vi.fn(),
  recoverControllerSavedTransfer: vi.fn(),
  grantControllerSavedGrade: host.grantControllerSavedGrade,
  commitControllerSavedGrade: vi.fn(),
  recoverControllerSavedGrade: vi.fn(),
  closeControllerSavedGrade: host.closeControllerSavedGrade,
  finishControllerSavedAction: host.finishControllerSavedAction,
  resumeControllerSavedAction: vi.fn(),
}));
vi.mock('../actions/ownership.ts', () => ({
  renewControllerAction: vi.fn(),
  markControllerActionUncertain: host.markControllerActionUncertain,
}));

import { closeExhaustedAutomaticReview, runControllerSaved } from './main.ts';
import { runtimeHost } from '../runtime-host.fixture.ts';
import { ControllerOperationError } from '../diagnostics.ts';
import type * as DiagnosticsModule from '../diagnostics.ts';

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
  phase: 'saved',
  state: 'unknown',
  artifact_sha256: 'a'.repeat(64),
  saved: { active: true },
  resources: {
    concurrency: 4,
    cpu_millis: 500,
    memory_mib: 768,
    disk_mib: 128,
    pids: 192,
    timeout_seconds: 0,
    model_calls: 0,
    model_tokens: 0,
  },
  lease_expires_at: new Date(Date.now() + 120000).toISOString(),
});
const trialId = '10000000-0000-4000-8000-000000000006';
const { unit } = controllerSavedIdentity(action);
const trialUnit = unit + '-' + sha256(Buffer.from(trialId)).slice(0, 32);
/** Concurrency 1 runs every trial under the parent unit, as the saved serial path does. */
const serialAction = controllerExecutionActionSchema.parse({
  ...action,
  resources: { ...action.resources, concurrency: 1 },
});

const queuedTrialId = 'scenario-0-coding-agent-0-repeat-1';
const gradeId = '10000000-0000-4000-8000-000000000009';
const record = `trials/${queuedTrialId}/attempts/1/trial.json`;
const captured = controllerTrialCheckpointSchema.parse({
  org_id: scope.org_id,
  evaluation_id: scope.evaluation_id,
  execution_id: scope.execution_id,
  trial_id: queuedTrialId,
  attempt: 1,
  request_id: scope.request_id,
  controller_id: scope.controller_id,
  controller_epoch: scope.action_revision,
  owner_epoch: scope.action_revision,
  protocol: 'trial_capture_v1',
  schema_version: 1,
  sequence: 1,
  status: 'completed',
  action_revision: scope.action_revision,
  config_sha256: 'b'.repeat(64),
  input_sha256: 'c'.repeat(64),
  preparation_sha256: 'd'.repeat(64),
  release_hash: action.artifact_sha256,
  redaction_checked: true,
  attempts: [
    {
      trial_id: queuedTrialId,
      attempt: 1,
      status: 'completed',
      record,
      grade: null,
      recovery: { status: 'not_started', envelope: null, missing: [] },
    },
  ],
  files: [
    { path: 'execution.json', bytes: 10, sha256: 'e'.repeat(64) },
    { path: record, bytes: 10, sha256: 'f'.repeat(64) },
  ],
});
const capturedBody = canonicalJson(toJsonValue(captured));
const sourceCheckpoint = {
  key: 'captures/source.json',
  bytes: capturedBody.bytes.length,
  sha256: capturedBody.hash,
};
const queuedTrial = {
  trial_id: queuedTrialId,
  state: 'queued',
  reviewer: null,
  grade_id: gradeId,
  attempt: 1,
  created_at: '2026-11-26T09:00:00.000Z',
  native_checkpoint: sourceCheckpoint,
  baseline_checkpoint: null,
};
const savedWork = (overrides: Record<string, unknown> = {}) => ({
  config: {
    scenarios: [{ id: 'scenario-1' }],
    agents: [{ kind: 'claude' }],
    settings: { repetitions: 1 },
  },
  review_agents: [{ kind: 'claude' }],
  controller_action: { state: 'running' },
  trials: [queuedTrial],
  cancelled: false,
  organization_live: true,
  eligible: true,
  judging: false,
  ...overrides,
});

beforeEach(() => {
  vi.resetAllMocks();
  host.pinnedControllerRuntime.mockResolvedValue({
    runtime: config,
    manifest: { files: { 'dist/controller-grade.js': {} } },
  });
  runtimeHost().reset();
  runtimeHost().seed('/controller', 'directory', { mode: 0o750 });
  runtimeHost().seed('/controller/saved', 'directory', { mode: 0o750 });
  host.optionalControllerFact.mockResolvedValue(null);
  host.saveControllerFact.mockResolvedValue(undefined);
  host.stageControllerSavedFiles.mockImplementation(
    (_pool: unknown, _store: unknown, _bucket: unknown, _scope: unknown, target: string) => {
      // Staging writes the target as the controller; sealing hands it to the child.
      runtimeHost().seed(target, 'directory', { mode: 0o700 });
      return Promise.resolve();
    },
  );
  host.readControllerSavedMetadata.mockResolvedValue(captured);
  host.grantControllerSavedGrade.mockResolvedValue(true);
  host.stageControllerObservation.mockResolvedValue(undefined);
  host.runBoundedChild.mockImplementation((_config: unknown, input: { directory: string }) => {
    // The grading child runs as uid 2000 and must be able to enter its tree.
    runtimeHost().child.enter(input.directory);
    return Promise.resolve({ code: 0, stdout: '{}', stderr: '' });
  });
});

afterAll(async () => {
  store.close();
  await pool.$client.end();
});

const live = () =>
  Promise.reject(new Error('Runtime descendants remain active; preserve the workspace.'));

test('a parallel cancelled trial with a live child fails before it closes', async () => {
  const work = {
    config: {},
    controller_action: { state: 'unknown' },
    trials: [{ trial_id: trialId, state: 'cancelled', reviewer: null }],
    cancelled: true,
    organization_live: false,
    eligible: true,
    judging: false,
  };
  host.readControllerSavedWork.mockResolvedValue(work);
  host.childHostProof.mockImplementation(live);

  await expect(
    runControllerSaved(config, pool, store, action, new AbortController().signal, 4),
  ).rejects.toThrow('Runtime descendants remain active');

  // The cancelled trial and then the failure path each prove the child stopped.
  expect(host.childHostProof).toHaveBeenNthCalledWith(1, config, trialUnit);
  expect(host.childHostProof).toHaveBeenNthCalledWith(2, config, trialUnit);
  expect(host.childHostProof).toHaveBeenCalledTimes(2);
  expect(host.markControllerActionUncertain).toHaveBeenCalledWith(pool, scope);
});

test('the verified resume site only confirms the finished trial child', async () => {
  host.readControllerSavedWork.mockResolvedValue({
    ...savedWork({ trials: [{ ...queuedTrial, state: 'grading' }] }),
  });
  host.optionalControllerFact.mockImplementation((path: string) =>
    Promise.resolve(
      path.endsWith('grade-verified.json')
        ? {
            scope,
            artifact_sha256: action.artifact_sha256,
            trial_id: queuedTrialId,
            grade_id: gradeId,
            invocation_sha256: 'b'.repeat(64),
            unit,
          }
        : null,
    ),
  );
  host.childHostProof.mockImplementation(live);

  await expect(
    runControllerSaved(config, pool, store, serialAction, new AbortController().signal, 1),
  ).rejects.toThrow('Runtime descendants remain active');

  expect(host.childHostProof).toHaveBeenNthCalledWith(1, config, unit);
});

test('the cancelled queued site only confirms before it closes the trial', async () => {
  host.readControllerSavedWork.mockResolvedValue(savedWork({ cancelled: true }));
  host.childHostProof.mockImplementation(live);

  await expect(
    runControllerSaved(config, pool, store, serialAction, new AbortController().signal, 1),
  ).rejects.toThrow('Runtime descendants remain active');

  expect(host.childHostProof).toHaveBeenNthCalledWith(1, config, unit);
});

test('the queued launch site only confirms before staging and granting', async () => {
  host.readControllerSavedWork.mockResolvedValue(savedWork());
  host.childHostProof.mockImplementation(live);

  await expect(
    runControllerSaved(config, pool, store, serialAction, new AbortController().signal, 1),
  ).rejects.toThrow('Runtime descendants remain active');

  expect(host.childHostProof).toHaveBeenNthCalledWith(1, config, unit);
  expect(host.stageControllerSavedFiles).not.toHaveBeenCalled();
  expect(host.grantControllerSavedGrade).not.toHaveBeenCalled();
});

test('the post-grade site refuses a child that is still live', async () => {
  host.readControllerSavedWork.mockResolvedValue(savedWork());
  let confirms = 0;
  host.childHostProof.mockImplementation((_config: unknown, target: unknown) => {
    confirms += 1;
    return confirms === 1 ? Promise.resolve({ unit: target }) : live();
  });

  await expect(
    runControllerSaved(config, pool, store, serialAction, new AbortController().signal, 1),
  ).rejects.toThrow('Runtime descendants remain active');

  // The launch site proves the child stopped, the child runs, and the post-grade site
  // refuses the child that is still live.
  expect(host.childHostProof).toHaveBeenNthCalledWith(1, config, unit);
  expect(host.childHostProof).toHaveBeenNthCalledWith(2, config, unit);
  expect(host.runBoundedChild).toHaveBeenCalledTimes(1);
});

const missingImage = () =>
  new ControllerOperationError(
    'CONTROLLER_REVIEWER_IMAGE_MISSING',
    'The sealed release must provide one registry reviewer image for claude.',
  );
const reviewWork = (overrides: Record<string, unknown> = {}) =>
  savedWork({ judging: true, ...overrides });

const stopProof = {
  kind: 'pod',
  protocol: 'controller_child_pod_v1',
  unit,
  pods: [],
  node_runtime_absent: true,
  workspace_absent: true,
  observed_at: new Date().toISOString(),
};
const reviewRelease = () =>
  host.pinnedControllerRuntime.mockResolvedValue({
    runtime: config,
    manifest: { files: { 'dist/controller-grade.js': {}, 'dist/controller-judge.js': {} } },
  });

test('a missing reviewer image ends the trial as failed without a retry', async () => {
  reviewRelease();
  host.readControllerSavedWork.mockResolvedValue(reviewWork());
  host.childHostProof.mockResolvedValue(stopProof);
  host.controllerModelCredential.mockResolvedValue({
    network: {},
    nonce: 'n'.repeat(43),
    base_url: 'http://gateway',
  });
  host.planControllerReviewer.mockRejectedValue(missingImage());

  await expect(
    runControllerSaved(config, pool, store, serialAction, new AbortController().signal, 1),
  ).resolves.toBeUndefined();

  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(pool, scope, queuedTrialId, 'failed');
  expect(host.finishControllerSavedAction).toHaveBeenCalledTimes(1);
  expect(host.reportControllerError).toHaveBeenCalledTimes(1);
  expect(host.markControllerActionUncertain).not.toHaveBeenCalled();
  expect(host.grantControllerSavedGrade).not.toHaveBeenCalled();
});

test('cancelling during a missing reviewer image settles the trial as cancelled', async () => {
  reviewRelease();
  host.readControllerSavedWork
    .mockResolvedValueOnce(reviewWork())
    .mockResolvedValueOnce(reviewWork())
    .mockResolvedValue(reviewWork({ cancelled: true }));
  host.childHostProof.mockResolvedValue(stopProof);
  host.controllerModelCredential.mockResolvedValue({
    network: {},
    nonce: 'n'.repeat(43),
    base_url: 'http://gateway',
  });
  host.planControllerReviewer.mockRejectedValue(missingImage());

  await runControllerSaved(config, pool, store, serialAction, new AbortController().signal, 1);

  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(
    pool,
    scope,
    queuedTrialId,
    'cancelled',
  );
  expect(host.finishControllerSavedAction).toHaveBeenCalledTimes(1);
});

test('a missing pinned release ends the action as failed without a retry', async () => {
  host.pinnedControllerRuntime.mockRejectedValue(
    new ControllerOperationError('CONTROLLER_RELEASE_MISSING', 'No longer installed.'),
  );
  host.readControllerSavedWork.mockResolvedValue(savedWork());
  host.childHostProof.mockResolvedValue(stopProof);

  await expect(
    runControllerSaved(config, pool, store, serialAction, new AbortController().signal, 1),
  ).rejects.toMatchObject({ code: 'CONTROLLER_RELEASE_MISSING' });

  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(pool, scope, queuedTrialId, 'failed');
  expect(host.finishControllerSavedAction).toHaveBeenCalledTimes(1);
  expect(host.runBoundedChild).not.toHaveBeenCalled();
});

test('cancelling during a missing pinned release settles the action as cancelled', async () => {
  host.pinnedControllerRuntime.mockRejectedValue(
    new ControllerOperationError('CONTROLLER_RELEASE_MISSING', 'No longer installed.'),
  );
  host.readControllerSavedWork.mockResolvedValue(savedWork({ cancelled: true }));
  host.childHostProof.mockResolvedValue(stopProof);

  await expect(
    runControllerSaved(config, pool, store, serialAction, new AbortController().signal, 1),
  ).rejects.toMatchObject({ code: 'CONTROLLER_RELEASE_MISSING' });

  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(
    pool,
    scope,
    queuedTrialId,
    'cancelled',
  );
  expect(host.finishControllerSavedAction).toHaveBeenCalledTimes(1);
});

test('a transient release failure still retries without settling', async () => {
  host.pinnedControllerRuntime.mockRejectedValue(new Error('EIO'));

  await expect(
    runControllerSaved(config, pool, store, serialAction, new AbortController().signal, 1),
  ).rejects.toThrow('EIO');

  expect(host.closeControllerSavedGrade).not.toHaveBeenCalled();
  expect(host.finishControllerSavedAction).not.toHaveBeenCalled();
});

const automaticAction = controllerExecutionActionSchema.parse({
  ...serialAction,
  automatic_trial_id: queuedTrialId,
});

test('an automatic review out of attempts closes its trial as failed and finishes', async () => {
  host.readControllerSavedWork.mockResolvedValue(savedWork({ eligible: false }));
  host.childHostProof.mockResolvedValue(stopProof);

  await expect(closeExhaustedAutomaticReview(config, pool, automaticAction)).resolves.toBe(true);

  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(pool, scope, queuedTrialId, 'failed');
  expect(host.finishControllerSavedAction).toHaveBeenCalledWith(
    pool,
    scope,
    { protocol: 'controller_saved_stop_v1', scope, host: stopProof },
    queuedTrialId,
  );
});

test('an automatic review out of attempts discards its held reviewer, then closes', async () => {
  const reviewer = { placement_requested: true, launch_requested: true, release_proof: null };
  host.readControllerSavedWork
    .mockResolvedValueOnce(savedWork({ trials: [{ ...queuedTrial, reviewer }] }))
    .mockResolvedValue(savedWork({ eligible: false }));
  host.childHostProof.mockResolvedValue(stopProof);

  await expect(closeExhaustedAutomaticReview(config, pool, automaticAction)).resolves.toBe(true);

  expect(host.discardExhaustedReviewer).toHaveBeenCalledWith(
    config,
    expect.anything(),
    scope,
    queuedTrialId,
    reviewer,
    config,
  );
  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(pool, scope, queuedTrialId, 'failed');
  expect(host.finishControllerSavedAction).toHaveBeenCalledTimes(1);
});

test('a failed attempt discards a placed reviewer that was never launched', async () => {
  const reviewer = { placement_requested: true, launch_requested: false, release_proof: null };
  host.readControllerSavedWork.mockResolvedValue(
    savedWork({ trials: [{ ...queuedTrial, reviewer }] }),
  );
  host.childHostProof.mockResolvedValue(stopProof);
  host.stageControllerSavedFiles.mockRejectedValue(new Error('non-retryable streaming request'));

  await expect(
    runControllerSaved(config, pool, store, serialAction, new AbortController().signal, 1),
  ).rejects.toThrow('non-retryable streaming request');

  expect(host.recoverUnstartedReviewer).toHaveBeenCalledWith(
    config,
    expect.anything(),
    scope,
    queuedTrialId,
    reviewer,
    config,
  );
});
