import { relative } from 'node:path';
import type { ReviewAttempt } from '@malm/eval-contracts';
import type { selectSavedReviews } from '../grading/review/select-reviews.ts';
import { reviewConcurrency } from '../grading/review/reviewer-policy.ts';
import { prepareReviewRuntime } from '../execution/review/runtime/prepare-runtime.ts';
import type { ReviewRuntime } from '../execution/review/review-runtime.schema.ts';
import { saveReviewAttempt } from '../storage/review/review-storage.ts';
import { createDiagnosticRedactor } from '../evidence/utils/diagnostic-redactor.ts';
import type { ReviewRunOptions } from './review-run.schema.ts';
import { reviewerSecrets } from './reviewer-access.ts';
import { prepareReviewEvidence } from './prepare-review-evidence.ts';
import { createReviewAttempt } from './review-attempt.ts';
import { runTrialAttempts } from './run-trial-attempts.ts';

type TrialWork = Awaited<ReturnType<typeof createReviewAttempt>> & {
  review: Awaited<ReturnType<typeof selectSavedReviews>>['reviews'][number];
  input: Awaited<ReturnType<typeof prepareReviewEvidence>>[number];
  retried: boolean;
  feedback?: string;
};

/** Execute selected reviews under the caller's execution ownership; never acquire a second execution lock. */
export const executeReviews = async (
  selection: Awaited<ReturnType<typeof selectSavedReviews>>,
  options: ReviewRunOptions = {},
  prepared?: Awaited<ReturnType<typeof prepareReviewEvidence>>,
) => {
  const controller = new AbortController();
  const executionOptions: ReviewRunOptions = {
    ...options,
    signal: options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal,
    onFatal: (error) => {
      controller.abort(error);
      options.onFatal?.(error);
    },
  };
  const environment = options.environment ?? process.env;
  const secrets = [
    ...(await reviewerSecrets(selection, environment)),
    ...(options.modelCredentials ?? [])
      .map((binding) => environment[binding.credential_env])
      .filter((value): value is string => Boolean(value)),
  ];
  const redact = createDiagnosticRedactor(secrets, 'structured');
  for (const { expectation } of selection.reviews) {
    const submission = JSON.stringify({ expectation: expectation.text });
    if (redact(submission) !== submission) {
      throw new Error('The saved expectation contains credential material.');
    }
  }
  const effective = Math.min(
    new Set(selection.reviews.map((review) => review.trial.trial_id)).size,
    reviewConcurrency(
      selection.reviews.map((review) => review.reviewers),
      selection.concurrency,
    ),
  );
  const evidence =
    prepared ?? (await prepareReviewEvidence(selection, secrets, redact, options.signal));
  const runtimes = new Map<string, Promise<ReviewRuntime>>();
  const runtimeFor = (reviewer: (typeof selection.config.agents)[number]) => {
    let runtime = runtimes.get(reviewer.kind);
    if (!runtime) {
      runtime = options.runtime
        ? Promise.resolve(options.runtime)
        : (options.prepareRuntime ?? prepareReviewRuntime)(reviewer, executionOptions.signal);
      runtimes.set(reviewer.kind, runtime);
    }
    return runtime;
  };
  const queued: TrialWork[] = await Promise.all(
    selection.reviews.map(async (review, index) => {
      const input = evidence[index];
      const choice = review.reviewers[0];
      if (!input || !choice) {
        throw new Error('A selected review has no evidence or reviewer.');
      }
      return {
        ...(await createReviewAttempt(selection, review, input, choice, effective)),
        review,
        input,
        retried: false,
      };
    }),
  );
  const results: Array<{ path: string; attempt: ReviewAttempt }> = [];
  const outcomes: Array<{
    trial_id: string;
    expectation_id: string;
    attempt_id: string;
    status: ReviewAttempt['status'];
  }> = [];
  const trials = new Map<string, typeof queued>();
  for (const work of queued) {
    const group = trials.get(work.record.trial_id) ?? [];
    group.push(work);
    trials.set(work.record.trial_id, group);
  }
  const groups = [...trials.values()];
  let cursor = 0;
  let recoveryError: { code: string; message: string } | undefined;
  const correctiveFeedback = (message: string) =>
    `Your previous answer was rejected: ${message}${
      message.startsWith('The cited line does not exist')
        ? ' Cite only lines that exist.'
        : ' Correct the submission so it passes validation and resubmit.'
    }`;
  const worker = async () => {
    while (cursor < groups.length) {
      let pending: TrialWork[] = groups[cursor++] ?? [];
      while (pending.length) {
        const batch = pending;
        pending = [];
        // A session never mixes reviewers; a corrective retry keeps its original reviewer position.
        const sessions = new Map<number, Array<(typeof batch)[number]>>();
        for (const work of batch) {
          const position = work.record.selection.position;
          sessions.set(position, [...(sessions.get(position) ?? []), work]);
        }
        for (const works of sessions.values()) {
          const saved = new Map<number, string>();
          const commit = async (index: number, attempt: ReviewAttempt) => {
            const work = works[index];
            if (!work) {
              throw new Error('The submitted expectation is not assigned.');
            }
            const path = await saveReviewAttempt(work.directory, attempt);
            await options.onAttempt?.(attempt, path);
            saved.set(index, path);
          };
          const result = recoveryError
            ? {
                records: await Promise.all(
                  works.map(async (work, index): Promise<ReviewAttempt> => {
                    const attempt: ReviewAttempt = {
                      ...work.record,
                      status: 'error',
                      finished_at: new Date().toISOString(),
                      error: recoveryError ?? {
                        code: 'JUDGE_RECOVERY_REQUIRED',
                        message: 'Reviewer recovery is required.',
                      },
                    };
                    await commit(index, attempt);
                    return attempt;
                  }),
                ),
                unsafe: true,
              }
            : await runTrialAttempts(
                works,
                selection,
                executionOptions,
                runtimeFor,
                redact,
                commit,
              );
          if (result.unsafe) {
            recoveryError = {
              code: 'JUDGE_RECOVERY_REQUIRED',
              message:
                'The batch stopped because a reviewer requires recovery. Inspect retained container and credential state.',
            };
          }
          for (const [index, final] of result.records.entries()) {
            const work = works[index];
            const path = saved.get(index);
            if (!work || !path) {
              throw new Error('The expectation result was not persisted.');
            }
            results.push({ path, attempt: final });
            const next = work.review.reviewers[final.selection.position + 1];
            const rejected =
              final.status === 'error' && final.error.code === 'JUDGE_ATTEMPT_FAILED'
                ? final
                : undefined;
            const retry =
              // Only the last configured reviewer is retried, so a retry never spends a fallback's budget.
              rejected && !next && !work.retried && !options.signal?.aborted && !recoveryError
                ? rejected
                : undefined;
            if (
              final.status === 'completed' ||
              final.status === 'cancelled' ||
              options.signal?.aborted ||
              recoveryError ||
              (!retry && !next)
            ) {
              outcomes.push({
                trial_id: final.trial_id,
                expectation_id: final.expectation_id,
                attempt_id: final.attempt_id,
                status: final.status,
              });
            } else if (retry) {
              pending.push({
                ...(await createReviewAttempt(
                  selection,
                  work.review,
                  work.input,
                  {
                    reviewer: retry.reviewer,
                    source: retry.selection.source,
                    reasoning_effort: retry.selection.reasoning_effort,
                  },
                  effective,
                  retry,
                  'validation',
                )),
                review: work.review,
                input: work.input,
                retried: true,
                feedback: correctiveFeedback(retry.error.message),
              });
            } else if (next) {
              pending.push({
                ...(await createReviewAttempt(
                  selection,
                  work.review,
                  work.input,
                  next,
                  effective,
                  final,
                )),
                review: work.review,
                input: work.input,
                retried: work.retried,
              });
            }
          }
        }
      }
    }
  };
  const workers = await Promise.allSettled(Array.from({ length: effective }, worker));
  if (workers.some((worker) => worker.status === 'rejected')) {
    throw new Error(
      'A review attempt could not be persisted. Preserve the review directories and correct storage access before retrying; completed sibling records remain available.',
    );
  }
  return {
    execution_id: selection.record.execution_id,
    status:
      options.signal?.aborted ||
      (!recoveryError && outcomes.some((outcome) => outcome.status === 'cancelled'))
        ? 'cancelled'
        : recoveryError || outcomes.some((outcome) => outcome.status !== 'completed')
          ? 'error'
          : 'completed',
    advisory: true,
    concurrency: { configured: selection.concurrency, effective },
    outcomes,
    attempts: results.map(({ path, attempt }) => ({
      ...attempt,
      path: relative(selection.directory, path),
    })),
  };
};
