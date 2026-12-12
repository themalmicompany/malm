import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { openDatabase } from '../../../../database/connection.ts';
import { createObjectStore } from '@malm/object-storage';
import {
  captured,
  config,
  gradeId,
  savedWork,
  scope,
  serialAction,
  unit,
} from './saved.fixture.ts';
import type { stageControllerSavedFiles } from './files.ts';

const host = vi.hoisted(() => ({
  readControllerSavedWork: vi.fn(),
  markControllerActionUncertain: vi.fn(),
  pinnedControllerRuntime: vi.fn(),
  childHostProof: vi.fn(),
  optionalControllerFact: vi.fn(),
  saveControllerFact: vi.fn(),
  stageControllerSavedFiles: vi.fn<typeof stageControllerSavedFiles>(),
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
vi.mock('../../../analysis/controller/plan-secret.ts', () => ({
  copyAnalysisPlanSecret: vi.fn(() => Promise.resolve()),
  removeAnalysisPlanSecret: vi.fn(() => Promise.resolve()),
}));
vi.mock('../reviewers/plan.ts', () => ({ planControllerReviewer: host.planControllerReviewer }));
vi.mock('../reviewers/runtime.ts', () => ({
  releaseSavedReviewer: vi.fn(),
  recoverUnstartedReviewer: host.recoverUnstartedReviewer,
  discardExhaustedReviewer: host.discardExhaustedReviewer,
  stopSavedReviewer: vi.fn(),
  recoverSavedReviewer: vi.fn(),
}));
vi.mock('../runtime/child-pod.ts', () => ({
  childHostProof: host.childHostProof,
  childRetained: () => Promise.resolve(false),
}));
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
  finishControllerSavedAction: host.finishControllerSavedAction,
  resumeControllerSavedAction: vi.fn(),
}));
vi.mock('../actions/saved-grade.ts', () => ({
  grantControllerSavedTransfer: vi.fn(),
  recoverControllerSavedTransfer: vi.fn(),
  grantControllerSavedGrade: host.grantControllerSavedGrade,
  commitControllerSavedGrade: vi.fn(),
  recoverControllerSavedGrade: vi.fn(),
  closeControllerSavedGrade: host.closeControllerSavedGrade,
}));
vi.mock('../actions/ownership.ts', () => ({
  renewControllerAction: vi.fn(),
  markControllerActionUncertain: host.markControllerActionUncertain,
}));

import { runControllerSaved } from './main.ts';
import { runtimeHost } from '../runtime-host.fixture.ts';
import { ControllerOperationError } from '../diagnostics.ts';
import type * as DiagnosticsModule from '../diagnostics.ts';

const pool = openDatabase(config.CONTROLLER_DATABASE_URL);
const store = createObjectStore({
  endpoint: config.S3_ENDPOINT,
  region: config.S3_REGION,
  accessKeyId: config.S3_ACCESS_KEY_ID,
  secretAccessKey: config.S3_SECRET_ACCESS_KEY,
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
  host.stageControllerSavedFiles.mockImplementation(() => {
    // Staging writes the target as the controller; sealing hands it to the child.
    const target = host.stageControllerSavedFiles.mock.lastCall?.[1].directory;
    if (target) {
      runtimeHost().seed(target, 'directory', { mode: 0o700 });
    }
    return Promise.resolve();
  });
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

test('a plan execution plans its reviewer on the plan token and the plan Secret', async () => {
  reviewRelease();
  host.readControllerSavedWork.mockResolvedValue(reviewWork({ plan_auth: true }));
  host.childHostProof.mockResolvedValue(stopProof);
  host.controllerModelCredential.mockResolvedValue({
    network: {},
    nonce: 'n'.repeat(43),
    base_url: 'http://gateway',
  });
  host.planControllerReviewer.mockRejectedValue(missingImage());

  await runControllerSaved({ config, pool, store }, serialAction, {
    signal: new AbortController().signal,
    concurrency: 1,
  });

  expect(host.controllerModelCredential.mock.lastCall?.[0]).toMatchObject({ planAuth: true });
  expect(host.planControllerReviewer.mock.lastCall?.[2]).toMatchObject({
    network: {
      plan_auth: {
        execution_id: scope.execution_id,
        org_id: scope.org_id,
        analysis_id: gradeId,
        plans: ['claude-plan'],
      },
    },
  });
});

test('a key execution plans its reviewer without the plan token or Secret', async () => {
  reviewRelease();
  host.readControllerSavedWork.mockResolvedValue(reviewWork());
  host.childHostProof.mockResolvedValue(stopProof);
  host.controllerModelCredential.mockResolvedValue({
    network: {},
    nonce: 'n'.repeat(43),
    base_url: 'http://gateway',
  });
  host.planControllerReviewer.mockRejectedValue(missingImage());

  await runControllerSaved({ config, pool, store }, serialAction, {
    signal: new AbortController().signal,
    concurrency: 1,
  });

  expect(host.controllerModelCredential.mock.lastCall?.[0]).toMatchObject({ planAuth: false });
  expect(host.planControllerReviewer.mock.lastCall?.[2]).not.toHaveProperty('network.plan_auth');
});
