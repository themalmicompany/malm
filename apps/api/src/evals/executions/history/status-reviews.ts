import { sameJson } from '@malm/contracts';
import type { z } from 'zod';
import {
  executionReviewerReleaseSchema,
  type kubernetesStatusExecutionSchema,
  type ExecutionAttemptStatusRow,
  type ExecutionReviewState,
  type ExecutionReviewStatusRow,
} from './status.schema.ts';
import { attemptKey, proves } from './status-attempts.ts';
import { sandbox as adapter } from '../controller/sandbox/adapter.ts';

type Review = ExecutionReviewStatusRow;
type ReviewState = ExecutionReviewState;
type Execution = z.infer<typeof kubernetesStatusExecutionSchema>;
type ReviewerRelease = z.infer<typeof executionReviewerReleaseSchema>;
type ReviewerReleaseProof = NonNullable<ReviewerRelease['release_proof']>;
type Sandbox = NonNullable<ReviewerRelease['identity']>;

const reviewState = (review: Review): ReviewState => {
  if (review.state === 'verified' || review.state === 'failed' || review.state === 'cancelled') {
    return review.state;
  }
  if (review.action_state === 'claimed') {
    return 'requested';
  }
  if (review.action_state === 'unknown') {
    return 'unknown';
  }
  return review.state;
};

type ReviewReleaseState = 'verified' | 'pending' | 'not_started';

// A never-launched reviewer may have no sandbox; its absence proof settles the cleanup.
const placementReleaseState = (reviewer: ReviewerRelease): ReviewReleaseState =>
  reviewer.launch_requested !== true && sameJson(reviewer.stop_proof ?? null, null)
    ? 'verified'
    : 'pending';

const stoppedReviewerReleased = (
  review: Review,
  {
    stop,
    identity,
    proof,
  }: {
    stop: ReviewerReleaseProof | null | undefined;
    identity: Sandbox;
    proof: ReviewerReleaseProof;
  },
) => {
  const acknowledgement = review.checkpoint_sha256;
  return (
    stop !== undefined &&
    stop !== null &&
    proves(() => adapter.stopped(stop, identity)) &&
    review.state === 'verified' &&
    acknowledgement !== null &&
    proves(() => adapter.released(proof, identity, acknowledgement))
  );
};

const launchedReleaseState = (
  review: Review,
  reviewer: ReviewerRelease,
  proof: ReviewerReleaseProof,
): ReviewReleaseState => {
  const { identity } = reviewer;
  if (identity === undefined || identity === null) {
    return 'pending';
  }
  if (reviewer.launch_requested !== true) {
    return proves(() => adapter.released(proof, identity, null)) ? 'verified' : 'pending';
  }
  return stoppedReviewerReleased(review, { stop: reviewer.stop_proof, identity, proof })
    ? 'verified'
    : 'pending';
};

const reviewReleaseState = (review: Review): ReviewReleaseState => {
  const reviewer = executionReviewerReleaseSchema.safeParse(review.reviewer);
  if (!reviewer.success || reviewer.data.placement_requested !== true) {
    return 'not_started';
  }
  const proof = reviewer.data.release_proof;
  if (proof === undefined || proof === null) {
    return 'pending';
  }
  if (proves(() => adapter.absent(proof, reviewer.data.identity ?? null))) {
    return placementReleaseState(reviewer.data);
  }
  return launchedReleaseState(review, reviewer.data, proof);
};

const automaticReviewCounts = (
  reviews: Review[],
  workRequest: Execution['work_request'],
  selected: Set<string>,
) => {
  const automaticRequest = ['execute', 'rerun'].includes(workRequest.action);
  const counts: Record<ReviewState, number> & { total: number } = {
    total: 0,
    queued: 0,
    requested: 0,
    verified: 0,
    failed: 0,
    cancelled: 0,
    unknown: 0,
  };
  for (const review of reviews) {
    if (
      review.request_id !== workRequest.request_id ||
      (!review.automatic && !automaticRequest) ||
      !selected.has(attemptKey(review.trial_id, review.attempt))
    ) {
      continue;
    }
    counts[reviewState(review)] += 1;
    counts.total += 1;
  }
  return counts;
};

/** Tallies the current request's reviews for the selected attempts. */
export const countReviews = (input: {
  execution: Execution;
  attempts: ExecutionAttemptStatusRow[];
  reviews: Review[];
}) => {
  const { execution, attempts, reviews } = input;
  const selected = new Set(
    attempts.map((attempt) => attemptKey(attempt.trial_id, attempt.attempt)),
  );
  const currentReviews = reviews.filter(
    (review) =>
      review.request_id === execution.work_request.request_id &&
      selected.has(attemptKey(review.trial_id, review.attempt)),
  );
  const review_release = { verified: 0, pending: 0, not_started: 0 };
  for (const review of currentReviews) {
    review_release[reviewReleaseState(review)] += 1;
  }
  return {
    review_release,
    automatic_reviews: automaticReviewCounts(reviews, execution.work_request, selected),
    times: {
      reviewClaimedAt: currentReviews.map((review) => review.claimed_at),
      reviewLaunchedAt: currentReviews.map((review) => review.launch_granted_at),
      reviewCommittedAt: currentReviews.map((review) => review.grade_committed_at),
    },
  };
};
