import type { z } from 'zod';
import { canonicalJson, toJsonValue, ApiError } from '@malm/contracts';

import {
  gradeSchema,
  runRecordSchema,
  trialRecordSchema,
  checkpointNativeDiagnostic,
  trialGradeVerdict,
} from '@malm/eval-contracts';
import type { workerCheckpointSchema } from '@malm/eval-contracts';
import { capturePrefix } from '../allocation.ts';
import { verifyRetainedGrading } from '../grading.ts';
import { readNativeFile, type NativeFiles, type NativeFilesInput } from './read.ts';
import { verifyRecovery, type NativeRecoveryCheck } from './recovery.ts';

type Attempt = z.infer<typeof workerCheckpointSchema>['attempts'][number];
type Trial = z.infer<typeof trialRecordSchema>;
type Execution = z.infer<typeof runRecordSchema>;
type Grade = z.infer<typeof gradeSchema>;
type AttemptCheck = NativeRecoveryCheck & { citationBudget: { remaining: number } };

const executionDiffers = ({ row, manifest }: NativeFiles, execution: Execution) =>
  execution.execution_id !== row.id ||
  execution.evaluation_id !== row.evaluation_id ||
  canonicalJson(toJsonValue(execution.config)).hash !== manifest.config_sha256 ||
  canonicalJson(toJsonValue(execution.candidate)).hash !== manifest.preparation_sha256 ||
  (manifest.redaction_checked && execution.redaction_sha256 === undefined) ||
  (manifest.status === 'completed' && execution.status !== 'completed');

const verifyExecutionRecord = async (native: NativeFiles) => {
  const execution = await readNativeFile(native, 'execution.json', runRecordSchema);
  if (executionDiffers(native, execution)) {
    throw new ApiError(
      409,
      'TRIAL_CHECKPOINT_SCOPE_INVALID',
      'Execution record differs from its frozen inputs.',
    );
  }
  return execution;
};

const trialDiffers = (row: NativeFiles['row'], attempt: Attempt, trial: Trial) => {
  const selected = row.selected_trials.find((item) => item.trial_id === attempt.trial_id);
  return (
    trial.execution_id !== row.id ||
    trial.trial_id !== attempt.trial_id ||
    trial.attempt !== attempt.attempt ||
    trial.status !== attempt.status ||
    trial.scenario_id !== selected?.scenario_id ||
    trial.coding_agent_index !== selected.coding_agent_index ||
    trial.repetition !== selected.repetition
  );
};

const gradeDiffers = (
  row: NativeFiles['row'],
  grade: Grade,
  scope: { trial: Trial; path: string },
) => {
  const { trial, path } = scope;
  const scenario = row.config_snapshot.scenarios.find((item) => item.id === trial.scenario_id);
  return (
    grade.execution_id !== row.id ||
    grade.trial_id !== trial.trial_id ||
    path !== `grades/${trial.trial_id}/${grade.grade_id}.json` ||
    canonicalJson(toJsonValue(grade.checks.requirements)).hash !==
      canonicalJson(toJsonValue(scenario?.requirements ?? [])).hash
  );
};

const verdictReady = (manifest: NativeFiles['manifest'], execution: Execution) =>
  manifest.status === 'completed' &&
  execution.status === 'completed' &&
  !execution.failure &&
  !execution.finalization_errors?.length &&
  !execution.grading_errors?.length;

const verifyGrade = async (check: AttemptCheck, attempt: Attempt, trial: Trial) => {
  if (!attempt.grade) {
    return 'incomplete';
  }
  const { native, execution, citationBudget } = check;
  const { store, bucket, prefix, row, manifest, signal } = native;
  if (!attempt.grade.startsWith(`grades/${trial.trial_id}/`)) {
    throw new ApiError(
      409,
      'TRIAL_CHECKPOINT_SCOPE_INVALID',
      'Grade is outside its selected attempt.',
    );
  }
  const grade = await readNativeFile(native, attempt.grade, gradeSchema);
  if (gradeDiffers(row, grade, { trial, path: attempt.grade })) {
    throw new ApiError(
      409,
      'TRIAL_CHECKPOINT_SCOPE_INVALID',
      'Grade differs from accepted grading requirements.',
    );
  }
  await verifyRetainedGrading({
    store,
    bucket,
    prefix,
    org_id: row.org_id,
    manifest,
    grade,
    trial,
    config: row.config_snapshot,
    signal,
    citationBudget,
  });
  const references = [
    ...grade.checks.findings.flatMap((finding) => finding.evidence),
    ...grade.reviews.flatMap((review) => review.evidence),
  ];
  if (
    references.some((reference) => !manifest.files.some((file) => file.path === reference.path))
  ) {
    throw new ApiError(
      409,
      'TRIAL_CHECKPOINT_INCOMPLETE',
      'Required grading evidence is missing from the retained inventory.',
    );
  }
  return verdictReady(manifest, execution) ? trialGradeVerdict(attempt, grade) : 'incomplete';
};

const verifyAttempt = async (check: AttemptCheck, attempt: Attempt) => {
  const { native } = check;
  const { row, manifest } = native;
  const trial = await readNativeFile(native, attempt.record, trialRecordSchema);
  if (trialDiffers(row, attempt, trial)) {
    throw new ApiError(
      409,
      'TRIAL_CHECKPOINT_SCOPE_INVALID',
      'Trial record differs from its assigned identity.',
    );
  }
  if (manifest.status === 'completed' && trial.status === 'completed' && !attempt.grade) {
    throw new ApiError(
      409,
      'TRIAL_CHECKPOINT_INCOMPLETE',
      'Completed trial requires retained grading.',
    );
  }
  await verifyRecovery(check, attempt, trial);
  const verdict = await verifyGrade(check, attempt, trial);
  return {
    trial_id: attempt.trial_id,
    attempt: attempt.attempt,
    grade_sha256: manifest.files.find((file) => file.path === attempt.grade)?.sha256 ?? null,
    verdict,
  };
};

export const verifyNativeFiles = async (input: NativeFilesInput) => {
  const native = { ...input, prefix: capturePrefix(input.row) };
  const execution = await verifyExecutionRecord(native);
  const check = { native, execution, citationBudget: { remaining: 128 } };
  const outcomes = [];
  for (const attempt of input.manifest.attempts) {
    outcomes.push(await verifyAttempt(check, attempt));
  }
  return { outcomes, diagnostic: checkpointNativeDiagnostic(execution) };
};
