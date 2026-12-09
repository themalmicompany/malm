import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import type { ObjectStore } from '@malm/object-storage';
import type { controllerExecutionActionSchema } from '@malm/eval-contracts';
import type { Database } from '../../../../database/connection.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import type { readControllerSavedWork } from '../actions/saved.ts';
import {
  closeControllerSavedGrade,
  commitControllerSavedGrade,
  recoverControllerSavedGrade,
} from '../actions/saved-grade.ts';
import type { childHostProof } from '../runtime/child-pod.ts';
import type { captureSavedReviewer } from '../reviewers/capture.ts';
import type { SavedTransferAuthorization } from './files.ts';
import type { controllerSavedIntentSchema, controllerSavedVerifiedSchema } from './saved.schema.ts';

export type SavedHost = { config: ExecutionControllerConfig; pool: Database; store: ObjectStore };
export type SavedAction = z.infer<typeof controllerExecutionActionSchema>;
export type SavedWork = Awaited<ReturnType<typeof readControllerSavedWork>>;
export type SavedTrialRow = SavedWork['trials'][number];
export type SavedReviewer = NonNullable<SavedTrialRow['reviewer']>;
type SavedIntent = z.infer<typeof controllerSavedIntentSchema>;

/** What every step of one saved action shares. */
export type SavedActionContext = SavedHost & {
  action: SavedAction;
  scope: SavedAction['scope'];
  /** The pinned release's runtime configuration. */
  runtime: ExecutionControllerConfig;
  root: string;
  reviewing: boolean;
  parallel: boolean;
  /** The shutdown signal. */
  signal: AbortSignal;
  /** Aborts on shutdown or when the lease is lost. */
  workSignal: AbortSignal;
  trialUnit: (trial: string) => string;
  /** Every site proves its child pods stopped and retires orphans a crash left behind. */
  confirm: (unit: string) => ReturnType<typeof childHostProof>;
};

/** One trial of a saved action, with the work read when the trial started. */
export type SavedTrialBase = {
  run: SavedActionContext;
  trial: SavedTrialRow;
  work: SavedWork;
  unit: string;
  directory: string;
};

/** A trial with its launch markers; recovery may move `target` to an offline attempt. */
export type SavedTrialSite = SavedTrialBase & {
  target: string;
  recovery: Awaited<ReturnType<typeof captureSavedReviewer>> | undefined;
  intent: SavedIntent | null;
  issued: SavedIntent | null;
  authorization: SavedTransferAuthorization;
};

/** Refuse a state directory the runtime could redirect or write. */
export const assertPrivateDirectory = async (path: string, message: string) => {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== 0 ||
    info.gid !== 2000 ||
    info.mode & 0o027
  ) {
    throw new Error(message);
  }
};

/** The checkpoint a grading child left in `directory`, or null when it left none. */
export const savedOutput = (directory: string) =>
  lstat(join(directory, 'saved-grading.json')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return null;
  });

export const closeSavedTrial = (run: SavedActionContext, trial: string, cancelled: boolean) =>
  closeControllerSavedGrade(
    run.pool,
    { scope: run.scope, trial },
    cancelled ? 'cancelled' : 'failed',
  );

/** An automatic review that lost its eligibility recovers its grade instead of committing it. */
export const recordSavedGrade = (
  base: SavedTrialBase,
  head: z.infer<typeof controllerSavedVerifiedSchema>['head'],
  invocation: string,
) =>
  base.run.action.automatic_trial_id && !base.work.eligible
    ? recoverControllerSavedGrade(base.run.pool, base.run.scope, { head, invocation })
    : commitControllerSavedGrade(base.run.pool, base.run.scope, head);
