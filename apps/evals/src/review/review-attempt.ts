import { v4 as randomUUID } from 'uuid';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reviewAttemptSchema, type ReviewAttempt } from '@malm/eval-contracts';
import { evidenceDigest } from '../evidence/review/package-evidence.ts';
import type { selectSavedReviews } from '../grading/review/select-reviews.ts';
import type { ReviewerChoice } from '../grading/review/review-options.schema.ts';
import { saveReviewAttempt } from '../storage/review/review-storage.ts';
import type { prepareReviewEvidence } from './prepare-review-evidence.ts';

export const createReviewAttempt = async (
  selection: Awaited<ReturnType<typeof selectSavedReviews>>,
  review: Awaited<ReturnType<typeof selectSavedReviews>>['reviews'][number],
  evidence: Awaited<ReturnType<typeof prepareReviewEvidence>>[number],
  choice: ReviewerChoice,
  effective: number,
  previous?: ReviewAttempt,
  retry?: 'validation',
) => {
  const id = randomUUID();
  const directory = join(evidence.directory, 'attempts', id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, 'prompt.md'), evidence.prompt, { mode: 0o600 });
  await writeFile(join(directory, 'schema.json'), evidence.schemaBody, { mode: 0o600 });
  await writeFile(join(directory, 'raw-output.txt'), '', { mode: 0o600 });
  await writeFile(join(directory, 'reviewer.log'), '', { mode: 0o600 });
  const record = reviewAttemptSchema.options[0].parse({
    version: 5,
    task_execution_id: review.trial.harbor_trial_id ?? null,
    policy_version: 'independent-v1',
    judgment_id: evidence.id,
    attempt_id: id,
    execution_id: selection.record.execution_id,
    trial_id: review.trial.trial_id,
    expectation_id: review.expectation.id,
    expectation: review.expectation.text,
    expectation_sha256: evidenceDigest(review.expectation.text),
    evidence_sha256: evidence.snapshot.sha256,
    prompt_sha256: evidenceDigest(evidence.prompt),
    schema_sha256: evidenceDigest(evidence.schemaBody),
    reviewer: choice.reviewer,
    selection: {
      source: choice.source,
      position: previous
        ? retry
          ? previous.selection.position
          : previous.selection.position + 1
        : 0,
      previous_attempt_id: previous?.attempt_id ?? null,
      fallback_reason: previous && 'error' in previous ? previous.error.message : null,
      ...(retry ? { retry } : {}),
      reasoning_effort: choice.reasoning_effort,
    },
    runtime: null,
    concurrency: { configured: selection.concurrency, effective },
    timeout_seconds: 0,
    created_at: new Date().toISOString(),
    started_at: null,
    finished_at: null,
    usage: {},
    raw_output: 'raw-output.txt',
    logs: 'reviewer.log',
    status: 'queued',
  });
  await saveReviewAttempt(directory, record);
  return { ...evidence, directory, record };
};
