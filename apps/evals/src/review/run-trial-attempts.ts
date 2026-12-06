import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ReviewAttempt } from '@malm/eval-contracts';
import { evidenceDigest } from '../evidence/review/package-evidence.ts';
import {
  validateIndependentSubmission,
  verifyReviewEvidence,
} from '../grading/review/validate-review.ts';
import {
  renderCorrectiveReviewPrompt,
  renderTrialReviewPrompt,
} from '../grading/review/render-prompt.ts';
import { executeReview } from '../execution/review/execute-review.ts';
import type {
  ReviewBackendResult,
  ReviewRuntime,
} from '../execution/review/review-runtime.schema.ts';
import { evaluationRuntimeFile } from '../runtime-file.ts';
import { saveReviewAttempt } from '../storage/review/review-storage.ts';
import { resolveReviewerCredential } from './reviewer-access.ts';
import type { createReviewAttempt } from './review-attempt.ts';
import type { selectSavedReviews } from '../grading/review/select-reviews.ts';
import type { ReviewRunOptions } from './review-run.schema.ts';

/** Commit expectation results while the independent trial session is still running. */
export const runTrialAttempts = async (
  works: Array<
    Awaited<ReturnType<typeof createReviewAttempt>> & {
      review: Awaited<ReturnType<typeof selectSavedReviews>>['reviews'][number];
      feedback?: string;
    }
  >,
  selection: Awaited<ReturnType<typeof selectSavedReviews>>,
  options: ReviewRunOptions,
  prepareRuntime: (reviewer: (typeof selection.config.agents)[number]) => Promise<ReviewRuntime>,
  redact: (value: string) => string,
  persist: (index: number, attempt: ReviewAttempt) => Promise<void>,
) => {
  const first = works[0];
  if (!first) {
    throw new Error('A trial reviewer needs at least one expectation.');
  }
  let runtime: ReviewRuntime | null = null;
  let admission: Awaited<ReturnType<NonNullable<ReviewRunOptions['admit']>>> | undefined;
  const records: ReviewAttempt[] = works.map((work) => work.record);
  const completed = new Set<number>();
  let storageError: Error | undefined;
  let unsafe = false;
  const finish = async (index: number, output: string, response?: ReviewBackendResult) => {
    if (completed.has(index)) {
      return;
    }
    const work = works[index];
    const record = records[index];
    if (!work || !record) {
      throw new Error('The submitted expectation is not assigned.');
    }
    const base = {
      ...record,
      finished_at: new Date().toISOString(),
      usage:
        works.length > 1
          ? index === 0
            ? { session_usage: 'session-usage.json' }
            : { shared_attempt_id: first.record.attempt_id }
          : (response?.usage ?? {}),
    };
    let final: ReviewAttempt;
    const interrupted = options.signal?.aborted || (response && response.status !== 'completed');
    try {
      await writeFile(join(work.directory, 'raw-output.txt'), redact(output), { mode: 0o600 });
      if (interrupted) {
        final = {
          ...base,
          status:
            options.signal?.aborted || response?.status === 'cancelled'
              ? 'cancelled'
              : response?.status === 'timed_out'
                ? 'timed_out'
                : 'error',
          error: {
            code: unsafe ? 'JUDGE_RECOVERY_REQUIRED' : 'JUDGE_EXECUTION_FAILED',
            message: redact(
              response?.error ?? 'The reviewer stopped before submitting this expectation.',
            ),
          },
        };
      } else {
        if (!runtime) {
          throw new Error('The reviewer runtime was not started.');
        }
        // Snapshot integrity failures are not the reviewer's fault and are never retried.
        let manifest: Awaited<ReturnType<typeof verifyReviewEvidence>> | undefined;
        let evidenceError: unknown;
        try {
          manifest = await verifyReviewEvidence(work.snapshot.directory, work.snapshot.sha256);
        } catch (error) {
          evidenceError = error;
        }
        if (!manifest) {
          final = {
            ...base,
            status: 'error',
            error: {
              code: 'JUDGE_EVIDENCE_UNVERIFIED',
              message: redact(
                evidenceError instanceof Error
                  ? evidenceError.message
                  : 'The evidence could not be verified.',
              ),
            },
          };
        } else {
          try {
            const review = await validateIndependentSubmission(
              redact(output),
              record.expectation_id,
              work.snapshot.directory,
              manifest,
            );
            final = { ...base, runtime, status: 'completed', judgment: review };
          } catch (error) {
            final = {
              ...base,
              status: 'error',
              error: {
                code: 'JUDGE_ATTEMPT_FAILED',
                message: redact(
                  error instanceof Error ? error.message : 'The submitted review is invalid.',
                ),
              },
            };
          }
        }
      }
      await persist(index, final);
      records[index] = final;
      completed.add(index);
    } catch (error) {
      storageError =
        error instanceof Error ? error : new Error('The review could not be persisted.');
      options.onFatal?.(storageError);
      throw storageError;
    }
  };
  let response: ReviewBackendResult;
  try {
    options.signal?.throwIfAborted();
    const binding = options.modelCredentials?.find(
      (binding) =>
        binding.trial_id === first.record.trial_id &&
        binding.attempt === first.review.trial.attempt,
    );
    const environment = options.environment ?? process.env;
    const credential = binding
      ? environment[binding.credential_env]
      : resolveReviewerCredential(selection.config, first.record.reviewer, environment);
    if (options.modelCredentials && !binding) {
      throw new Error('The reviewer has no assigned forwarding binding.');
    }
    if (!credential) {
      throw new Error('The selected reviewer credential is unavailable.');
    }
    runtime = await prepareRuntime(first.record.reviewer);
    admission = await options.admit?.(first.record.reviewer, options.signal);
    options.signal?.throwIfAborted();
    const prompt =
      works.length === 1
        ? first.feedback
          ? renderCorrectiveReviewPrompt(first.prompt, first.feedback)
          : first.prompt
        : renderTrialReviewPrompt(
            await readFile(evaluationRuntimeFile('grading/review/review-skill.md'), 'utf8'),
            works.map((work) => ({
              id: work.record.expectation_id,
              text: work.record.expectation,
              ...(work.feedback ? { feedback: work.feedback } : {}),
            })),
          );
    const startedAt = new Date().toISOString();
    for (const [index, work] of works.entries()) {
      const started = {
        ...work.record,
        runtime,
        prompt_sha256: evidenceDigest(prompt),
        started_at: startedAt,
        status: 'running' as const,
      };
      records[index] = started;
      await writeFile(join(work.directory, 'prompt.md'), prompt, { mode: 0o600 });
      await saveReviewAttempt(work.directory, started);
      await options.onStarted?.(started);
    }
    response = await (options.execute ?? executeReview)({
      runId: first.record.execution_id,
      runtime,
      reviewer: first.record.reviewer,
      credential,
      ...(binding ? { forwardedModel: { base_url: binding.base_url } } : {}),
      snapshot: first.snapshot.directory,
      prompt,
      reasoningEffort: first.record.selection.reasoning_effort,
      schema:
        works.length === 1
          ? first.schema
          : {
              type: 'object',
              properties: { submitted: { type: 'integer', const: works.length } },
              required: ['submitted'],
              additionalProperties: false,
            },
      ...(works.length > 1
        ? {
            submissions: {
              count: works.length,
              schema: first.schema,
              onSubmission: (index: number, output: string) => finish(index, output),
            },
          }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    unsafe = response.retryable === false;
    if (unsafe) {
      options.onFatal?.(
        new Error(
          `Reviewer recovery is required before retrying.${response.error ? ` ${redact(response.error)}` : ''}`,
        ),
      );
    }
    if (works.length === 1 && response.status === 'completed' && !unsafe) {
      await finish(0, response.output, response);
    }
  } catch (error) {
    if (storageError) {
      throw storageError;
    }
    response = {
      status: options.signal?.aborted ? 'cancelled' : 'error',
      output: '',
      usage: {},
      logs: [],
      error: redact(error instanceof Error ? error.message : 'The trial reviewer failed.'),
    };
  } finally {
    await admission?.release();
  }
  if (storageError) {
    throw storageError;
  }
  if (works.length > 1) {
    const path = join(first.directory, 'session-usage.json');
    await writeFile(`${path}.pending`, JSON.stringify(response.usage, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    await rename(`${path}.pending`, path);
  }
  for (const [index] of works.entries()) {
    if (!completed.has(index)) {
      await finish(index, '', {
        ...response,
        status: response.status === 'completed' ? 'error' : response.status,
        error: response.error ?? 'The trial reviewer did not submit this expectation.',
      });
    }
  }
  for (const [index, work] of works.entries()) {
    await writeFile(
      join(work.directory, 'reviewer.log'),
      index === 0
        ? redact(response.logs.join('\n'))
        : `Shared trial reviewer log: attempt ${first.record.attempt_id}\n`,
      { mode: 0o600 },
    );
  }
  return { records, unsafe };
};
