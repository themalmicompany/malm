import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { openDatabase } from '../../../../database/connection.ts';
import { createObjectStore } from '@malm/object-storage';
import { controllerExecutionActionSchema } from '@malm/eval-contracts';
import {
  action,
  captured,
  config,
  gradeId,
  queuedTrial,
  queuedTrialId,
  savedWork,
  scope,
  serialAction,
  trialId,
  trialUnit,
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

import { closeExhaustedAutomaticReview, runControllerSaved } from './main.ts';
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
    runControllerSaved({ config, pool, store }, action, {
      signal: new AbortController().signal,
      concurrency: 4,
    }),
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
    runControllerSaved({ config, pool, store }, serialAction, {
      signal: new AbortController().signal,
      concurrency: 1,
    }),
  ).rejects.toThrow('Runtime descendants remain active');

  expect(host.childHostProof).toHaveBeenNthCalledWith(1, config, unit);
});

test('the cancelled queued site only confirms before it closes the trial', async () => {
  host.readControllerSavedWork.mockResolvedValue(savedWork({ cancelled: true }));
  host.childHostProof.mockImplementation(live);

  await expect(
    runControllerSaved({ config, pool, store }, serialAction, {
      signal: new AbortController().signal,
      concurrency: 1,
    }),
  ).rejects.toThrow('Runtime descendants remain active');

  expect(host.childHostProof).toHaveBeenNthCalledWith(1, config, unit);
});

test('the queued launch site only confirms before staging and granting', async () => {
  host.readControllerSavedWork.mockResolvedValue(savedWork());
  host.childHostProof.mockImplementation(live);

  await expect(
    runControllerSaved({ config, pool, store }, serialAction, {
      signal: new AbortController().signal,
      concurrency: 1,
    }),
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
    runControllerSaved({ config, pool, store }, serialAction, {
      signal: new AbortController().signal,
      concurrency: 1,
    }),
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
    runControllerSaved({ config, pool, store }, serialAction, {
      signal: new AbortController().signal,
      concurrency: 1,
    }),
  ).resolves.toBeUndefined();

  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(
    pool,
    { scope, trial: queuedTrialId },
    'failed',
  );
  expect(host.finishControllerSavedAction).toHaveBeenCalledTimes(1);
  expect(host.reportControllerError).toHaveBeenCalledTimes(1);
  expect(host.markControllerActionUncertain).not.toHaveBeenCalled();
  expect(host.grantControllerSavedGrade).not.toHaveBeenCalled();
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

test('a Codex review on the ChatGPT plan plans on that plan, never the Claude token', async () => {
  reviewRelease();
  const codex = {
    kind: 'codex',
    model: 'gpt-5.6-luna',
    auth: { kind: 'api-key', key_env: 'OPENAI_API_KEY' },
  };
  host.readControllerSavedWork.mockResolvedValue(
    reviewWork({
      config: {
        scenarios: [{ id: 'scenario-1' }],
        agents: [codex],
        settings: { repetitions: 1 },
      },
      chatgpt_plan: true,
    }),
  );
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
        plans: ['chatgpt-plan'],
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

  await runControllerSaved({ config, pool, store }, serialAction, {
    signal: new AbortController().signal,
    concurrency: 1,
  });

  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(
    pool,
    { scope, trial: queuedTrialId },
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
    runControllerSaved({ config, pool, store }, serialAction, {
      signal: new AbortController().signal,
      concurrency: 1,
    }),
  ).rejects.toMatchObject({ code: 'CONTROLLER_RELEASE_MISSING' });

  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(
    pool,
    { scope, trial: queuedTrialId },
    'failed',
  );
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
    runControllerSaved({ config, pool, store }, serialAction, {
      signal: new AbortController().signal,
      concurrency: 1,
    }),
  ).rejects.toMatchObject({ code: 'CONTROLLER_RELEASE_MISSING' });

  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(
    pool,
    { scope, trial: queuedTrialId },
    'cancelled',
  );
  expect(host.finishControllerSavedAction).toHaveBeenCalledTimes(1);
});

test('a transient release failure still retries without settling', async () => {
  host.pinnedControllerRuntime.mockRejectedValue(new Error('EIO'));

  await expect(
    runControllerSaved({ config, pool, store }, serialAction, {
      signal: new AbortController().signal,
      concurrency: 1,
    }),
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

  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(
    pool,
    { scope, trial: queuedTrialId },
    'failed',
  );
  expect(host.finishControllerSavedAction).toHaveBeenCalledWith(
    pool,
    { scope, trial: queuedTrialId },
    { protocol: 'controller_saved_stop_v1', scope, host: stopProof },
  );
});

test('an automatic review out of attempts closes its grade, then discards its held reviewer', async () => {
  const reviewer = { placement_requested: true, launch_requested: true, release_proof: null };
  host.readControllerSavedWork
    .mockResolvedValueOnce(savedWork({ trials: [{ ...queuedTrial, reviewer }] }))
    .mockResolvedValue(savedWork({ eligible: false }));
  host.childHostProof.mockResolvedValue(stopProof);

  await expect(closeExhaustedAutomaticReview(config, pool, automaticAction)).resolves.toBe(true);

  expect(host.discardExhaustedReviewer).toHaveBeenCalledWith(
    expect.objectContaining({ config, scope }),
    { trial: queuedTrialId, reviewer },
    config,
  );
  expect(host.closeControllerSavedGrade).toHaveBeenCalledWith(
    pool,
    { scope, trial: queuedTrialId },
    'failed',
  );
  expect(host.closeControllerSavedGrade.mock.invocationCallOrder[0]).toBeLessThan(
    host.discardExhaustedReviewer.mock.invocationCallOrder[0] ?? 0,
  );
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
    runControllerSaved({ config, pool, store }, serialAction, {
      signal: new AbortController().signal,
      concurrency: 1,
    }),
  ).rejects.toThrow('non-retryable streaming request');

  expect(host.recoverUnstartedReviewer).toHaveBeenCalledWith(
    expect.objectContaining({ config, scope }),
    { trial: queuedTrialId, reviewer },
    config,
  );
});
