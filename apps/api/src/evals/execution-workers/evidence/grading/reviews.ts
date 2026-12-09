import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { reviewAttemptSchema } from '@malm/eval-contracts';
import type { Grade } from '@malm/eval-contracts';
import { invalid, type RetainedGrading } from './retained.ts';
import { verifyCitation, type RetainedSnapshot } from './snapshot.ts';

type Review = Grade['reviews'][number];
type Reviewing = RetainedGrading & {
  budget: { remaining: number };
  snapshot: RetainedSnapshot | undefined;
};

/** An accepted review must equal its completed attempt, and each citation must resolve. */
const verifyReview = async (
  context: Reviewing,
  review: Review,
  attemptRef: NonNullable<Review['judgment']>,
) => {
  const { reader, grade, basis, trial, snapshot } = context;
  const reviewDirectory = `judgments/${trial.trial_id}/${attemptRef.judgment_id}`;
  if (
    !snapshot ||
    !basis.evidence ||
    !basis.checks ||
    !isDeepStrictEqual(
      { attempt: attemptRef.path, evidence: snapshot.directory },
      {
        attempt: `${reviewDirectory}/attempts/${attemptRef.attempt_id}/attempt.json`,
        evidence: `${reviewDirectory}/evidence`,
      },
    )
  ) {
    throw invalid();
  }
  const attempt = await reader.read(attemptRef.path, reviewAttemptSchema, attemptRef.sha256);
  if (attempt.status !== 'completed') {
    throw invalid();
  }
  const { judgment: answer } = attempt;
  if (
    !isDeepStrictEqual(
      {
        execution_id: attempt.execution_id,
        trial_id: attempt.trial_id,
        task_execution_id: attempt.task_execution_id,
        evidence_sha256: attempt.evidence_sha256,
        attempt_id: attempt.attempt_id,
        review_id: attempt.judgment_id,
        expectation_id: attempt.expectation_id,
        expectation: attempt.expectation,
        expectation_sha256: attempt.expectation_sha256,
        answer: {
          expectation_id: answer.expectation_id,
          grade: answer.grade,
          explanation: answer.explanation,
        },
      },
      {
        execution_id: grade.execution_id,
        trial_id: trial.trial_id,
        task_execution_id: basis.task_execution_id,
        evidence_sha256: basis.evidence.sha256,
        attempt_id: attemptRef.attempt_id,
        review_id: attemptRef.judgment_id,
        expectation_id: review.expectation_id,
        expectation: review.expectation,
        expectation_sha256: createHash('sha256').update(review.expectation).digest('hex'),
        answer: {
          expectation_id: review.expectation_id,
          grade: review.grade,
          explanation: review.explanation,
        },
      },
    )
  ) {
    throw invalid();
  }
  for (const reference of answer.evidence) {
    await verifyCitation(reader, reference, { ...snapshot, budget: context.budget });
  }
};

/** Every cited evidence path must sit inside the frozen snapshot and in the checkpoint. */
export const verifyReviews = async (context: Reviewing) => {
  const { reader, grade, snapshot } = context;
  for (const ref of [
    ...grade.checks.findings.flatMap((item) => item.evidence),
    ...grade.reviews.flatMap((item) => item.evidence),
  ]) {
    if (!snapshot || !ref.path.startsWith(`${snapshot.directory}/`)) {
      throw invalid();
    }
    reader.fileAt(ref.path);
  }
  for (const review of grade.reviews) {
    const attemptRef = review.judgment;
    if (attemptRef) {
      await verifyReview(context, review, attemptRef);
    }
  }
};
