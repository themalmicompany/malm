import { vi } from 'vitest';
import { host } from './grading-host.fixture.ts';

/** Route every collaborator of runControllerSaved to the recording host. Import before main.ts. */
vi.mock('node:fs/promises', async () => {
  const { runtimeHostFileSystem } = await import('../runtime-host.fixture.ts');
  return runtimeHostFileSystem();
});
vi.mock('node:timers/promises', () => ({ setTimeout: host.delay }));
vi.mock('@malm/eval-contracts', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  controllerSavedJudgeInvocationSchema: { parse: (value: unknown) => value },
  controllerReviewerPlacementSchema: { parse: (value: unknown) => value },
}));
vi.mock('../release.ts', () => ({ pinnedControllerRuntime: host.pinned }));
vi.mock('../model.ts', () => ({ controllerModelCredential: host.credential }));
vi.mock('../reviewers/plan.ts', () => ({ planControllerReviewer: host.plan }));
vi.mock('../../../analysis/controller/plan-secret.ts', () => ({
  copyAnalysisPlanSecret: host.copyPlan,
  removeAnalysisPlanSecret: host.removePlan,
}));
vi.mock('../reviewers/capture.ts', () => ({ captureSavedReviewer: host.capture }));
vi.mock('../reviewers/runtime.ts', () => ({
  placeControllerReviewer: host.place,
  stopSavedReviewer: host.stopReviewer,
  releaseSavedReviewer: host.releaseReviewer,
  recoverUnstartedReviewer: host.recoverUnstarted,
  discardExhaustedReviewer: vi.fn(),
}));
vi.mock('./reviewer-owner.ts', () => ({ savedReviewerOwner: () => ({ read: host.ownerRead }) }));
vi.mock('../runtime/child-pod.ts', () => ({ childHostProof: host.proof }));
vi.mock('../runtime/child.ts', () => ({ runBoundedChild: host.child }));
vi.mock('../state.ts', () => ({
  optionalControllerFact: host.readFact,
  saveControllerFact: host.saveFact,
}));
vi.mock('./files.ts', () => ({
  controllerSavedStore: vi.fn(),
  stageControllerSavedFiles: host.stage,
  uploadControllerSavedFile: host.upload,
}));
vi.mock('../../../results/controller-saved.ts', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  readControllerSavedMetadata: host.readMetadata,
}));
vi.mock('../observation-grading.ts', () => ({
  stageControllerObservation: host.observation,
  verifyControllerObservation: host.verifyObservation,
}));
vi.mock('../../../execution-workers/evidence/native/files.ts', () => ({
  verifyNativeFiles: host.verifyNative,
}));
vi.mock('../capture/files.ts', () => ({ openCaptureFile: host.openFile }));
vi.mock('../actions/saved.ts', () => ({
  readControllerSavedWork: host.readWork,
  finishControllerSavedAction: host.finish,
  resumeControllerSavedAction: host.resume,
}));
vi.mock('../actions/saved-grade.ts', () => ({
  grantControllerSavedTransfer: host.transfer,
  recoverControllerSavedTransfer: host.recoverTransfer,
  grantControllerSavedGrade: host.grantGrade,
  commitControllerSavedGrade: host.commit,
  recoverControllerSavedGrade: host.recoverGrade,
  closeControllerSavedGrade: host.close,
}));
vi.mock('../actions/ownership.ts', () => ({
  renewControllerAction: host.renew,
  markControllerActionUncertain: host.markAction,
}));
vi.mock('../actions/automatic-judge.ts', () => ({
  renewAutomaticJudge: vi.fn(),
  markAutomaticJudgeUncertain: vi.fn(),
}));
vi.mock('../actions/reviewer.ts', () => ({
  grantControllerReviewerLaunch: host.grantLaunch,
  markControllerReviewerUncertain: host.markReviewer,
}));
