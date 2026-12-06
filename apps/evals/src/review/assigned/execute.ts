import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { atomicFile, durableDirectory } from '../../storage/io/atomic-file.ts';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';
import { gradeAssignedTrials } from '../../grading/assigned/grade.ts';
import { executeReviews } from '../review-saved-trials.ts';
import type { ReviewRunOptions } from '../review-run.schema.ts';
import { prepareAssignedReviews } from './prepare.ts';
import { assignedReviewCredentials } from './credentials.ts';
import type { AssignedReview } from './assignment.schema.ts';

/** Review a pinned snapshot into new state and grade revisions; never replace baseline files. */
export const judgeAssignedTrials = async (
  directory: string,
  input: AssignedReview,
  options: ReviewRunOptions & { environment: NodeJS.ProcessEnv },
) => {
  directory = await realpath(directory);
  const { work, selection, prepared, states } = await prepareAssignedReviews(
    directory,
    input,
    options.signal,
  );
  const bindings = assignedReviewCredentials(work, options);
  if (bindings) {
    options = { ...options, modelCredentials: bindings };
  }
  const save = async (trialId: string, exclusive = false) => {
    const state = states.get(trialId);
    if (!state) {
      throw new Error('Assigned review state is missing.');
    }
    await durableDirectory(dirname(join(directory, state.path)));
    await atomicFile(
      join(directory, state.path),
      JSON.stringify(state.data, null, 2) + '\n',
      !exclusive,
    );
  };
  for (const trialId of states.keys()) {
    options.signal?.throwIfAborted();
    await save(trialId, true);
  }
  const result = await executeReviews(
    selection,
    {
      ...options,
      onStarted: async (attempt) => {
        const state = states.get(attempt.trial_id)?.data;
        const review = state?.reviews.find(
          (entry) => entry.expectation_id === attempt.expectation_id,
        );
        if (!state || !review || review.status === 'completed') {
          throw new Error('Reviewer start differs from assigned work.');
        }
        state.status = 'running';
        state.started_at ??= attempt.started_at;
        review.status = 'running';
        review.attempt_id = attempt.attempt_id;
        await save(attempt.trial_id);
        await options.onStarted?.(attempt);
      },
      onAttempt: async (attempt, path) => {
        const state = states.get(attempt.trial_id)?.data;
        const review = state?.reviews.find(
          (entry) => entry.expectation_id === attempt.expectation_id,
        );
        if (!state || !review || review.status === 'completed') {
          throw new Error('Reviewer completion differs from assigned work.');
        }
        review.status = attempt.status;
        review.attempt_id = attempt.attempt_id;
        review.path = relative(directory, path);
        await save(attempt.trial_id);
        await options.onAttempt?.(attempt, path);
      },
    },
    prepared,
  );
  const references: { trial_id: string; path: string; sha256: string }[] = [];
  for (const [trialId, state] of states) {
    state.data.status =
      result.status === 'cancelled'
        ? 'cancelled'
        : state.data.reviews.every((review) => review.status === 'completed')
          ? 'completed'
          : 'error';
    state.data.finished_at = new Date().toISOString();
    if (state.data.status === 'error') {
      state.data.error = 'One or more assigned reviews did not complete.';
    }
    await save(trialId);
    references.push({
      trial_id: trialId,
      path: state.path,
      sha256: evidenceDigest(await readFile(join(directory, state.path))),
    });
  }
  const trials = work.trials.map((trial) => {
    const reference = references.find((entry) => entry.trial_id === trial.trial_id);
    if (!reference) {
      throw new Error('Assigned review revision was not saved.');
    }
    return {
      trial_id: trial.trial_id,
      attempt: trial.attempt,
      trial_sha256: trial.trial_sha256,
      grade_id: trial.grade_id,
      created_at: trial.created_at,
      judge_state: { path: reference.path, sha256: reference.sha256 },
    };
  });
  const revisions = await gradeAssignedTrials(
    directory,
    { execution_id: work.execution_id, execution_sha256: work.execution_sha256, trials },
    result.status === 'cancelled' ? undefined : options.signal,
  );
  return { ...result, advisory: false, revisions, states: references };
};
