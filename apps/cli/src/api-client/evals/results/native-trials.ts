import { parseJson } from '@malm/contracts';
import {
  checkpointJsonBytes,
  gradeSchema,
  runRecordSchema,
  trialGradeVerdict,
  type controllerExecutionCheckpointSchema,
  type workerControlCheckpointSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { apiClientError } from '../../client.ts';
import { jsonHash } from '../setup/definition.ts';
import { artifactBytes } from './transfer.ts';
import { unchanged, type loadEvidence } from './context.ts';

type Evidence = Awaited<ReturnType<typeof loadEvidence>>;
type EvidenceRead = { context: Evidence; signal: AbortSignal };
type Grade = z.infer<typeof gradeSchema>;

/** A retained native checkpoint: neither a control checkpoint nor a paged controller checkpoint. */
type NativeManifest = Exclude<
  NonNullable<Evidence['manifest']>,
  | z.infer<typeof workerControlCheckpointSchema>
  | z.infer<typeof controllerExecutionCheckpointSchema>
>;
type NativeRead = EvidenceRead & { manifest: NativeManifest };
type NativeAttempt = NativeManifest['attempts'][number];

const jsonArtifact = async <T extends z.ZodType>(
  read: EvidenceRead,
  path: string,
  schema: T,
): Promise<z.infer<T>> => {
  const { context } = read;
  const index = context.manifest?.files.findIndex((file) => file.path === path) ?? -1;
  const file = context.manifest?.files[index];
  if (!file || !context.manifest || file.bytes > checkpointJsonBytes(context.manifest, path)) {
    throw apiClientError('RESULT_INCOMPLETE', 'Required result metadata is missing or oversized.');
  }
  const chunks: Uint8Array[] = [];
  await artifactBytes(
    context.account,
    `${context.root}/artifacts/${String(index)}`,
    file,
    (chunk) => {
      chunks.push(chunk);
      return Promise.resolve();
    },
    read.signal,
  );
  return schema.parse(parseJson(Buffer.concat(chunks).toString('utf8')));
};

const attemptScenario = (execution: Evidence['execution'], trialId: string) => {
  const selected = execution.selected_trials.find((item) => item.trial_id === trialId);
  return execution.config_snapshot.scenarios.find((item) => item.id === selected?.scenario_id);
};

const scenarioDiffers = (grade: Grade, scenario: ReturnType<typeof attemptScenario>) =>
  jsonHash(grade.checks.requirements) !== jsonHash(scenario?.requirements ?? []) ||
  jsonHash(
    grade.reviews.map((review) => ({
      id: review.expectation_id,
      expectation: review.expectation,
    })),
  ) !== jsonHash(scenario?.expectations ?? []);

const gradeScopeDiffers = (read: NativeRead, attempt: NativeAttempt, grade: Grade) => {
  const { execution } = read.context;
  const scenario = attemptScenario(execution, attempt.trial_id);
  return (
    grade.execution_id !== execution.id ||
    grade.trial_id !== attempt.trial_id ||
    attempt.grade !== `grades/${attempt.trial_id}/${grade.grade_id}.json` ||
    scenarioDiffers(grade, scenario)
  );
};

/** The revision a current grade or judge action allocated for this trial, if any. */
const allocatedRevision = (read: NativeRead, trialId: string) => {
  const { context, manifest } = read;
  const work = context.execution.work_request;
  if (
    !context.current ||
    !('kind' in manifest) ||
    (work.action !== 'grade' && work.action !== 'judge')
  ) {
    return undefined;
  }
  return work.grading_revisions.find((item) => item.trial_id === trialId);
};

const assertAllocatedRevision = (read: NativeRead, attempt: NativeAttempt, grade: Grade) => {
  const revision = allocatedRevision(read, attempt.trial_id);
  if (
    revision &&
    (grade.grade_id !== revision.grade_id ||
      grade.created_at !== revision.created_at ||
      attempt.attempt !== revision.attempt)
  ) {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'A graded grade differs from its allocated revision.',
    );
  }
};

const reviewPending = (read: NativeRead, attempt: NativeAttempt, grade: Grade) => {
  const { context, manifest } = read;
  return (
    context.current &&
    context.execution.status === 'completed' &&
    manifest.status === 'completed' &&
    manifest.redaction_checked &&
    attempt.status === 'completed' &&
    grade.reviews.some((review) => review.grade === 'pending')
  );
};

const readAttemptGrade = async (read: NativeRead, attempt: NativeAttempt) => {
  const trial = { trial_id: attempt.trial_id, attempt: attempt.attempt };
  if (!attempt.grade) {
    return { trial: { ...trial, complete: false, failed: false }, pendingReview: false };
  }
  const grade = await jsonArtifact(read, attempt.grade, gradeSchema);
  if (gradeScopeDiffers(read, attempt, grade)) {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'A retained grade differs from the selected trial requirements.',
    );
  }
  assertAllocatedRevision(read, attempt, grade);
  const failed =
    grade.checks.findings.some((finding) => finding.verdict === 'fail') ||
    grade.reviews.some((review) => review.grade === 'failed');
  return {
    trial: { ...trial, complete: trialGradeVerdict(attempt, grade) !== 'incomplete', failed },
    pendingReview: reviewPending(read, attempt, grade),
  };
};

const nativeRecordComplete = (native: z.infer<typeof runRecordSchema>, manifest: NativeManifest) =>
  native.status === 'completed' &&
  !native.failure &&
  !native.finalization_errors?.length &&
  (('kind' in manifest && manifest.kind === 'grade') || !native.grading_errors?.length);

/** Verify the retained execution record and every attempt grade of a native checkpoint. */
export const readNativeTrials = async (read: NativeRead) => {
  const { context, manifest } = read;
  const { execution } = context;
  const native = await jsonArtifact(read, 'execution.json', runRecordSchema);
  if (
    native.execution_id !== execution.id ||
    native.evaluation_id !== execution.evaluation_id ||
    jsonHash(native.config) !== manifest.config_sha256
  ) {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'The retained execution record differs from this execution.',
    );
  }
  let complete = nativeRecordComplete(native, manifest);
  const trials: { trial_id: string; attempt: number; complete: boolean; failed: boolean }[] = [];
  let pendingReviewTrial: string | undefined;
  for (const attempt of manifest.attempts) {
    const graded = await readAttemptGrade(read, attempt);
    if (graded.pendingReview) {
      pendingReviewTrial ??= attempt.trial_id;
    }
    trials.push(graded.trial);
    complete &&= graded.trial.complete;
  }
  await unchanged(context, read.signal);
  return { trials, pendingReviewTrial, complete };
};
