import { dirname, posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha256 } from '@malm/contracts';
import {
  judgeEvidenceManifestSchema,
  reviewAttemptSchema,
  automaticJudgmentStateSchema,
  inputPathSchema,
  type Grade,
  type TrialRecord,
} from '@malm/eval-contracts';
import type { inventory } from './inventory.ts';
import { CaptureError, frozenCheckSchema } from './capture.schema.ts';

const invalid = () => new CaptureError('TRIAL_CHECKPOINT_SCOPE_INVALID');
export const retainGrade = async (
  files: ReturnType<typeof inventory>,
  executionId: string,
  trial: TrialRecord,
  grade: Grade | null,
) => {
  if (!trial.harbor_trial_id) {
    if (grade?.basis?.task_execution_id) {
      throw invalid();
    }
    return;
  }
  const prefix = `judgments/${trial.trial_id}/`;
  const statePath = `${prefix}executions/${trial.harbor_trial_id}/state.json`;
  const stateBody = await files.add(statePath, undefined, true);
  if (!stateBody) {
    if (grade?.basis?.evidence || grade?.basis?.checks) {
      throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
    }
    return;
  }
  const state = await files.json(statePath, automaticJudgmentStateSchema);
  if (
    state.execution_id !== executionId ||
    state.trial_id !== trial.trial_id ||
    state.task_execution_id !== trial.harbor_trial_id ||
    state.status === 'superseded'
  ) {
    throw invalid();
  }
  if (
    grade?.basis &&
    (grade.basis.task_execution_id !== trial.harbor_trial_id ||
      !isDeepStrictEqual(grade.basis.evidence, state.snapshot) ||
      !isDeepStrictEqual(grade.basis.checks, state.checks ?? null))
  ) {
    throw invalid();
  }
  if (state.snapshot) {
    const snapshot = state.snapshot.path;
    if (
      !snapshot.startsWith(prefix) ||
      !/^[-a-f0-9]+\/evidence$/u.test(snapshot.slice(prefix.length))
    ) {
      throw invalid();
    }
    const manifest = await files.json(
      `${snapshot}/manifest.json`,
      judgeEvidenceManifestSchema,
      state.snapshot.sha256,
    );
    if (manifest.execution_id !== executionId || manifest.trial_id !== trial.trial_id) {
      throw invalid();
    }
    for (const source of manifest.sources) {
      if (source.status !== 'available') {
        continue;
      }
      inputPathSchema.parse(source.path);
      const path = posix.join(snapshot, source.path);
      if (!path.startsWith(`${snapshot}/`) || source.path.startsWith('/')) {
        throw invalid();
      }
      const body = await files.required(path, source.sha256);
      if (body.length !== source.bytes) {
        throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
      }
    }
    await files.required(`${snapshot}/timeline.jsonl`);
  }
  if (state.checks) {
    if (
      state.checks.path !== `${prefix}executions/${trial.harbor_trial_id}/checks.json` ||
      !state.snapshot
    ) {
      throw invalid();
    }
    const frozen = await files.json(state.checks.path, frozenCheckSchema, state.checks.sha256);
    if (
      frozen.task_execution_id !== trial.harbor_trial_id ||
      frozen.evidence_sha256 !== state.snapshot.sha256 ||
      (grade &&
        (!isDeepStrictEqual(frozen.checks, grade.checks) ||
          frozen.task_outcome !== grade.basis?.task_outcome))
    ) {
      throw invalid();
    }
  }
  for (const review of grade?.reviews ?? []) {
    if (
      review.judgment &&
      !state.reviews.some(
        (entry) =>
          entry.expectation_id === review.expectation_id &&
          entry.status === 'completed' &&
          entry.path === review.judgment.path &&
          entry.attempt_id === review.judgment.attempt_id,
      )
    ) {
      throw invalid();
    }
  }
  for (const review of state.reviews) {
    if (!review.path) {
      continue;
    }
    if (!review.path.startsWith(prefix)) {
      throw invalid();
    }
    const accepted = grade?.reviews.find(
      (item) => item.expectation_id === review.expectation_id,
    )?.judgment;
    const attempt = await files.json(review.path, reviewAttemptSchema, accepted?.sha256);
    if (
      attempt.execution_id !== executionId ||
      attempt.trial_id !== trial.trial_id ||
      attempt.task_execution_id !== trial.harbor_trial_id ||
      attempt.attempt_id !== review.attempt_id ||
      attempt.expectation_id !== review.expectation_id ||
      attempt.evidence_sha256 !== state.snapshot?.sha256 ||
      review.path !==
        `${prefix}${attempt.judgment_id}/attempts/${attempt.attempt_id}/attempt.json` ||
      (accepted &&
        (accepted.attempt_id !== attempt.attempt_id ||
          accepted.judgment_id !== attempt.judgment_id))
    ) {
      throw invalid();
    }
    const directory = dirname(review.path);
    await files.required(`${directory}/prompt.md`, attempt.prompt_sha256);
    await files.required(`${directory}/schema.json`, attempt.schema_sha256);
    if (attempt.raw_output !== 'raw-output.txt' || attempt.logs !== 'reviewer.log') {
      throw invalid();
    }
    await files.required(`${directory}/${attempt.raw_output}`);
    await files.required(`${directory}/${attempt.logs}`);
    if ('session_usage' in attempt.usage) {
      await files.required(`${directory}/session-usage.json`);
    }
  }
  for (const reference of [
    ...(grade?.checks.findings.flatMap((finding) => finding.evidence) ?? []),
    ...(grade?.reviews.flatMap((review) => review.evidence) ?? []),
  ]) {
    if (!reference.path.startsWith(prefix)) {
      throw invalid();
    }
    await files.required(reference.path);
  }
  return { path: statePath, sha256: sha256(stateBody) };
};
