import { sameJson } from '@malm/contracts';
import {
  checkpointReferenceSchema,
  controllerExecutionResultHeadSchema,
  controllerResultHeadSchema,
  kubernetesExecutionStatusSchema,
  type executionCapacityWaitSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type {
  kubernetesStatusExecutionSchema,
  ExecutionAttemptStatusRow,
  ExecutionReviewStatusRow,
} from './status.schema.ts';
import { captureWaitExplanation, classifyUnmaterialized } from './trials.ts';
import { countAttempts, trialFailure, verdictCounts } from './status-attempts.ts';
import { countReviews } from './status-reviews.ts';

type Attempt = ExecutionAttemptStatusRow;
type Review = ExecutionReviewStatusRow;
type Execution = z.infer<typeof kubernetesStatusExecutionSchema>;
type Status = z.infer<typeof kubernetesExecutionStatusSchema>;
type KubernetesStatusInput = {
  execution: Execution;
  attempts: Attempt[];
  reviews: Review[];
  unmaterialized: 'failed' | 'cancelled' | null;
  preparation_failure: Status['preparation_failure'];
  execution_failure: Status['execution_failure'];
  capacity_wait: z.infer<typeof executionCapacityWaitSchema> | null;
  report: {
    head: unknown;
    checkpoint: unknown;
  };
};
type ResultHead =
  z.infer<typeof controllerExecutionResultHeadSchema> | z.infer<typeof controllerResultHeadSchema>;
type AttemptCounts = ReturnType<typeof countAttempts>;
type ReviewCounts = ReturnType<typeof countReviews>;

const iso = (value: string) => new Date(value).toISOString();
const latest = (values: (string | null)[]) =>
  values
    .filter((value): value is string => value !== null)
    .map(iso)
    .sort()
    .at(-1) ?? null;
const earliest = (values: (string | null)[]) =>
  values
    .filter((value): value is string => value !== null)
    .map(iso)
    .sort()[0] ?? null;
const trialHeadAttempt = (head: z.infer<typeof controllerResultHeadSchema>, attempts: Attempt[]) =>
  attempts.some(
    (attempt) =>
      attempt.trial_id === head.trial_id &&
      attempt.attempt === head.attempt &&
      attempt.controller_id === head.controller_id &&
      attempt.controller_epoch === head.controller_epoch &&
      attempt.checkpoint_sha256 === head.manifest_sha256,
  );

const cleanupWaitExplanation = (
  wait: AttemptCounts['wait'],
  release: AttemptCounts['release'],
  reviewRelease: ReviewCounts['review_release'],
) =>
  captureWaitExplanation(wait) ??
  (release.pending_receipt > 0
    ? {
        code: 'awaiting_receipt' as const,
        message:
          'Trial release is committed; the release acknowledgement receipt is still pending.',
        trials: release.pending_receipt,
      }
    : reviewRelease.pending > 0
      ? {
          code: 'awaiting_reviewer_cleanup' as const,
          message: 'Reviewer workspace cleanup is still pending.',
          trials: reviewRelease.pending,
        }
      : null);

// Only queued trials wait on capacity; a recorded wait on a stopped execution is stale.
const capacityExplanation = (
  input: KubernetesStatusInput,
  trials: Status['trials'],
  total: number,
): Status['wait'] =>
  input.capacity_wait &&
  trials.queued > 0 &&
  ['queued', 'preparing', 'running'].includes(input.execution.status)
    ? {
        code: 'machine_capacity',
        message: `waiting for machine capacity: ${String(trials.running)} of ${String(total)} trials running; ${
          input.capacity_wait.limit === 'memory'
            ? `each trial reserves ~${String(Math.round((input.capacity_wait.per_trial_mib / 1024) * 10) / 10)} GiB of memory; memory is the limit — free memory`
            : 'disk is the limit — free disk'
        } or lower settings.concurrency.`,
        trials: trials.queued,
      }
    : null;

const resultHead = (value: unknown): ResultHead | null => {
  const reportHead = controllerExecutionResultHeadSchema.safeParse(value);
  const singleHead = controllerResultHeadSchema.safeParse(value);
  return reportHead.success ? reportHead.data : singleHead.success ? singleHead.data : null;
};

const headScopeMatches = (head: ResultHead, input: KubernetesStatusInput) => {
  const { execution } = input;
  return (
    head.org_id === execution.org_id &&
    head.execution_id === execution.id &&
    head.request_id === execution.work_request.request_id &&
    head.action_revision === execution.work_request.action_revision &&
    (head.protocol === 'controller_execution_results_v1'
      ? head.evaluation_id === execution.evaluation_id
      : trialHeadAttempt(head, input.attempts))
  );
};

const reportState = (input: KubernetesStatusInput, cleanupPending: boolean) => {
  const head = resultHead(input.report.head);
  const checkpoint = checkpointReferenceSchema.safeParse(input.report.checkpoint);
  const ready =
    head !== null &&
    checkpoint.success &&
    headScopeMatches(head, input) &&
    head.manifest_sha256 === checkpoint.data.sha256 &&
    sameJson(head.checkpoint, checkpoint.data) &&
    !cleanupPending;
  return { ready, status: head && ready ? head.status : null };
};

const finalizationActive = (
  execution: Execution,
  cleanupPending: boolean,
  waitingOnCleanup: boolean,
) =>
  cleanupPending ||
  ((execution.status === 'running' || execution.status === 'finalizing') && waitingOnCleanup);

const activeTrialStage = (
  execution: Execution,
  trials: Status['trials'],
): Status['stage'] | null => {
  if (trials.running > 0) {
    return 'running';
  }
  if (trials.stopping > 0) {
    return 'stopping';
  }
  if (trials.finalizing > 0) {
    return 'finalizing';
  }
  if (trials.requested > 0) {
    return 'requested';
  }
  if (trials.preparing > 0 || execution.status === 'preparing') {
    return 'preparing';
  }
  return trials.queued > 0 ? 'queued' : null;
};

const executionStage = (
  execution: Execution,
  counts: Pick<AttemptCounts, 'trials' | 'release'>,
  activeFinalization: boolean,
): Status['stage'] => {
  const { trials, release } = counts;
  const active =
    trials.queued +
    trials.preparing +
    trials.requested +
    trials.running +
    trials.stopping +
    trials.finalizing;
  return execution.status === 'unknown'
    ? 'unknown'
    : execution.cancel_requested_at !== null &&
        (release.unreleased > 0 || release.pending_receipt > 0 || active > 0)
      ? 'stopping'
      : (activeTrialStage(execution, trials) ??
        (activeFinalization ? 'finalizing' : execution.status));
};

export const buildKubernetesStatus = (input: KubernetesStatusInput): Status => {
  const { execution, attempts } = input;
  const total = Math.max(
    execution.selection_manifest?.count ?? execution.selected_trials.length,
    attempts.length,
  );
  const unmaterialized = classifyUnmaterialized(total - attempts.length, input.unmaterialized);
  const { trials, capture, stop, release, wait, times } = countAttempts(attempts, unmaterialized);
  const { review_release, automatic_reviews, times: reviewTimes } = countReviews(input);
  const verdicts = verdictCounts(attempts, total);
  const waitExplanation = cleanupWaitExplanation(wait, release, review_release);
  const reviewActive = automatic_reviews.queued + automatic_reviews.requested > 0;
  const cleanupPending = release.pending_receipt > 0 || review_release.pending > 0;
  const report = reportState(input, cleanupPending);
  const activeFinalization = finalizationActive(
    execution,
    cleanupPending,
    waitExplanation !== null || reviewActive,
  );
  return kubernetesExecutionStatusSchema.parse({
    observed_at: latest([
      ...times.claimedAt,
      ...times.startedAt,
      ...times.stoppedAt,
      ...times.capturedAt,
      ...times.releasedAt,
      ...reviewTimes.reviewClaimedAt,
      ...reviewTimes.reviewLaunchedAt,
      ...reviewTimes.reviewCommittedAt,
    ]),
    stage: executionStage(execution, { trials, release }, activeFinalization),
    total,
    wait: waitExplanation ?? capacityExplanation(input, trials, total),
    preparation_failure: input.preparation_failure,
    execution_failure: input.execution_failure,
    trial_failures: attempts.flatMap((attempt) => {
      const failure = trialFailure(attempt);
      return failure ? [failure] : [];
    }),
    trials,
    automatic_reviews,
    verdicts,
    capture,
    stop,
    release,
    review_release,
    report,
    timings: {
      requested_at: earliest(times.claimedAt),
      started_at: earliest(times.startedAt),
      stopped_at: latest(times.stoppedAt),
      captured_at: latest(times.capturedAt),
      released_at: latest(times.releasedAt),
      review_requested_at: earliest(reviewTimes.reviewClaimedAt),
      review_started_at: earliest(reviewTimes.reviewLaunchedAt),
      review_committed_at: latest(reviewTimes.reviewCommittedAt),
    },
  });
};
