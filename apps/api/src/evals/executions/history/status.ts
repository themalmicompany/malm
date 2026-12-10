import { sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import { sameJson } from '@malm/contracts';
import {
  checkpointReferenceSchema,
  controllerExecutionResultHeadSchema,
  controllerLaunchAbandonedCause,
  controllerNoStartProofSchema,
  controllerResultHeadSchema,
  controllerSavedTrialHeadSchema,
  controllerTrialExecutionFailureSchema,
  controllerTrialFailureSchema,
  controllerTrialVerdictSchema,
  kubernetesExecutionStatusSchema,
  kubernetesReleaseProofSchema,
  kubernetesStopProofSchema,
  trialPodIdentitySchema,
  type executionCapacityWaitSchema,
} from '@malm/eval-contracts';
import { controllerInterruptionSchema } from '../controller/ownership.schema.ts';
import type { z } from 'zod';
import {
  executionAttemptStatusRowSchema,
  executionReviewerReleaseSchema,
  executionReviewStatusRowSchema,
  executionStatusMetadataRowSchema,
  unmaterializedDispositionSchema,
  type kubernetesStatusExecutionSchema,
  type ExecutionAttemptStatusRow,
  type ExecutionReviewState,
  type ExecutionReviewStatusRow,
} from './status.schema.ts';
import {
  captureWaitExplanation,
  classifyUnmaterialized,
  selection,
  unmaterializedDisposition,
} from './trials.ts';
import { latestSavedGrade, trialVerdictSql } from './verdicts.ts';

type Attempt = ExecutionAttemptStatusRow;
type Review = ExecutionReviewStatusRow;
type Execution = z.infer<typeof kubernetesStatusExecutionSchema>;
type Status = z.infer<typeof kubernetesExecutionStatusSchema>;
type ReviewState = ExecutionReviewState;
type Classification = {
  stage: Status['stage'];
  capture: keyof Status['capture'];
  stop: keyof Status['stop'];
  release: keyof Status['release'];
  wait: 'missing' | 'capture' | 'release' | null;
  stoppedAt: string | null;
  capturedAt: string | null;
};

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
const attemptKey = (trialId: string, attempt: number) => `${trialId}\u0000${String(attempt)}`;
const trialHeadAttempt = (head: z.infer<typeof controllerResultHeadSchema>, attempts: Attempt[]) =>
  attempts.some(
    (attempt) =>
      attempt.trial_id === head.trial_id &&
      attempt.attempt === head.attempt &&
      attempt.controller_id === head.controller_id &&
      attempt.controller_epoch === head.controller_epoch &&
      attempt.checkpoint_sha256 === head.manifest_sha256,
  );

const noStart = (attempt: Attempt) => {
  const proof = controllerNoStartProofSchema.safeParse(attempt.safe_failure);
  return (
    !attempt.task_may_have_started &&
    proof.success &&
    attempt.controller_id !== null &&
    proof.data.scope.org_id === attempt.org_id &&
    proof.data.scope.execution_id === attempt.execution_id &&
    proof.data.scope.trial_id === attempt.trial_id &&
    proof.data.scope.attempt === attempt.attempt &&
    proof.data.scope.request_id === attempt.request_id &&
    proof.data.scope.controller_id === attempt.controller_id &&
    proof.data.scope.controller_epoch === attempt.controller_epoch
  );
};

const verifiedStop = (attempt: Attempt) => {
  const identity = trialPodIdentitySchema.safeParse(attempt.pod_identity);
  const proof = kubernetesStopProofSchema.safeParse(attempt.stop_proof);
  return (
    attempt.task_may_have_started &&
    identity.success &&
    proof.success &&
    sameJson(identity.data, proof.data.identity)
  );
};

const verifiedRelease = (attempt: Attempt, pending: boolean) => {
  const identity = trialPodIdentitySchema.safeParse(attempt.pod_identity);
  const proof = kubernetesReleaseProofSchema.safeParse(attempt.release_proof);
  return (
    attempt.released_at !== null &&
    attempt.capture_state === 'applied' &&
    !pending &&
    identity.success &&
    proof.success &&
    sameJson(identity.data, proof.data.identity) &&
    proof.data.acknowledgement_sha256 === attempt.capture_sha256
  );
};

/** The recorded cause of one terminal launch or trial failure; a lost cause still names itself. */
const trialFailure = (attempt: Attempt) => {
  if (!['failed', 'unknown'].includes(attempt.status)) {
    return undefined;
  }
  const noStart = controllerNoStartProofSchema.safeParse(attempt.safe_failure);
  const execution = controllerTrialExecutionFailureSchema.safeParse(attempt.safe_failure);
  const cause = noStart.success
    ? (noStart.data.cause ?? controllerLaunchAbandonedCause)
    : controllerInterruptionSchema.safeParse(attempt.safe_failure).success
      ? {
          code: 'CONTROLLER_TASK_INTERRUPTED',
          message: 'The controller lost the runtime after the task may have started.',
          next: 'Inspect the captured evidence for this trial, then retry the execution if its outcome is still needed.',
        }
      : execution.success
        ? execution.data.cause
        : undefined;
  return cause
    ? controllerTrialFailureSchema.parse({
        trial_id: attempt.trial_id,
        attempt: attempt.attempt,
        ...cause,
      })
    : undefined;
};

const trialStage = (attempt: Attempt): Status['stage'] => {
  if (attempt.controller_id === null) {
    return attempt.status;
  }
  if (attempt.start_granted_at === null && ['queued', 'preparing'].includes(attempt.status)) {
    return 'requested';
  }
  return attempt.status;
};

const classified = (attempt: Attempt): Classification => {
  const notStarted = noStart(attempt);
  const stopped = verifiedStop(attempt);
  const pending = attempt.release_receipt_pending === 'true';
  const applied = attempt.capture_state === 'applied';
  return {
    stage: trialStage(attempt),
    capture: applied ? 'complete' : stopped ? 'pending' : 'unavailable',
    stop: stopped ? 'verified' : notStarted ? 'not_started' : 'unverified',
    release:
      attempt.released_at === null
        ? 'unreleased'
        : pending
          ? 'pending_receipt'
          : verifiedRelease(attempt, pending)
            ? 'verified'
            : notStarted
              ? 'not_started'
              : 'unverified',
    wait:
      attempt.controller_id === null || attempt.released_at !== null
        ? null
        : applied
          ? 'release'
          : stopped
            ? 'capture'
            : ['preparing', 'running'].includes(attempt.status)
              ? null
              : 'missing',
    stoppedAt: stopped ? kubernetesStopProofSchema.parse(attempt.stop_proof).observed_at : null,
    capturedAt: applied ? attempt.capture_checkpoint_applied_at : null,
  };
};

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
const reviewReleaseState = (review: Review): ReviewReleaseState => {
  const reviewer = executionReviewerReleaseSchema.safeParse(review.reviewer);
  if (!reviewer.success || reviewer.data.placement_requested !== true) {
    return 'not_started';
  }
  const {
    identity,
    launch_requested: launched,
    stop_proof: stop,
    release_proof: proof,
  } = reviewer.data;
  if (proof === undefined || proof === null) {
    return 'pending';
  }
  if ('placement' in proof) {
    // A never-launched reviewer has no pod identity; its absence proof settles the cleanup.
    return launched !== true &&
      sameJson(proof.identity, identity ?? null) &&
      sameJson(stop ?? null, null)
      ? 'verified'
      : 'pending';
  }
  if (identity === undefined || identity === null || !sameJson(identity, proof.identity)) {
    return 'pending';
  }
  if (launched !== true) {
    return 'verified';
  }
  return stop !== undefined &&
    stop !== null &&
    sameJson(stop.identity, identity) &&
    review.state === 'verified' &&
    review.checkpoint_sha256 !== null &&
    'acknowledgement_sha256' in proof &&
    proof.acknowledgement_sha256 === review.checkpoint_sha256
    ? 'verified'
    : 'pending';
};

const automaticReviewCounts = (
  reviews: Review[],
  requestId: string,
  automaticRequest: boolean,
  selected: Set<string>,
) => {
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
      review.request_id !== requestId ||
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

const verdictCounts = (attempts: Attempt[], total: number) => {
  let passed = 0;
  let failed = 0;
  for (const attempt of attempts) {
    if (attempt.verdict === null) {
      continue;
    }
    const outcome =
      attempt.saved_outcome === null
        ? controllerTrialVerdictSchema.safeParse(attempt.capture_outcome)
        : controllerSavedTrialHeadSchema.safeParse(attempt.saved_outcome);
    if (!outcome.success) {
      continue;
    }
    passed += outcome.data.verdict === 'passed' ? 1 : 0;
    failed += outcome.data.verdict === 'failed' ? 1 : 0;
  }
  return { passed, failed, incomplete: total - passed - failed };
};

export const buildKubernetesStatus = (input: {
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
}): Status => {
  const { execution, attempts, reviews, report } = input;
  const trials: Status['trials'] = {
    queued: 0,
    preparing: 0,
    requested: 0,
    running: 0,
    stopping: 0,
    finalizing: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    unknown: 0,
  };
  const capture: Status['capture'] = { complete: 0, pending: 0, unavailable: 0 };
  const stop: Status['stop'] = { verified: 0, not_started: 0, unverified: 0 };
  const release: Status['release'] = {
    verified: 0,
    pending_receipt: 0,
    not_started: 0,
    unreleased: 0,
    unverified: 0,
  };
  const wait = { missing: 0, capture: 0, release: 0 };
  const total = Math.max(
    execution.selection_manifest?.count ?? execution.selected_trials.length,
    attempts.length,
  );
  const unmaterialized = classifyUnmaterialized(total - attempts.length, input.unmaterialized);
  const unmaterializedTotal =
    unmaterialized.queued + unmaterialized.failed + unmaterialized.cancelled;
  const unmaterializedStopped = unmaterialized.failed + unmaterialized.cancelled;
  trials.queued += unmaterialized.queued;
  trials.failed += unmaterialized.failed;
  trials.cancelled += unmaterialized.cancelled;
  capture.unavailable += unmaterializedTotal;
  stop.unverified += unmaterialized.queued;
  stop.not_started += unmaterializedStopped;
  release.unreleased += unmaterialized.queued;
  release.not_started += unmaterializedStopped;
  const stoppedAt: (string | null)[] = [];
  const capturedAt: (string | null)[] = [];
  const releasedAt: (string | null)[] = [];
  const claimedAt: (string | null)[] = [];
  const startedAt: (string | null)[] = [];
  for (const attempt of attempts) {
    const value = classified(attempt);
    trials[value.stage] += 1;
    capture[value.capture] += 1;
    stop[value.stop] += 1;
    release[value.release] += 1;
    if (value.wait) {
      wait[value.wait] += 1;
    }
    claimedAt.push(attempt.claimed_at);
    startedAt.push(attempt.start_granted_at);
    stoppedAt.push(value.stoppedAt);
    capturedAt.push(value.capturedAt);
    releasedAt.push(attempt.released_at);
  }
  const actionRevision = execution.work_request.action_revision;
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
  const reviewClaimedAt = currentReviews.map((review) => review.claimed_at);
  const reviewLaunchedAt = currentReviews.map((review) => review.launch_granted_at);
  const reviewCommittedAt = currentReviews.map((review) => review.grade_committed_at);
  const verdicts = verdictCounts(attempts, total);
  const automatic_reviews = automaticReviewCounts(
    reviews,
    execution.work_request.request_id,
    ['execute', 'rerun'].includes(execution.work_request.action),
    selected,
  );
  const waitExplanation =
    captureWaitExplanation(wait) ??
    (release.pending_receipt > 0
      ? {
          code: 'awaiting_receipt' as const,
          message:
            'Trial release is committed; the release acknowledgement receipt is still pending.',
          trials: release.pending_receipt,
        }
      : review_release.pending > 0
        ? {
            code: 'awaiting_reviewer_cleanup' as const,
            message: 'Reviewer workspace cleanup is still pending.',
            trials: review_release.pending,
          }
        : null);
  const reviewActive = automatic_reviews.queued + automatic_reviews.requested > 0;
  const reportHead = controllerExecutionResultHeadSchema.safeParse(report.head);
  const singleHead = controllerResultHeadSchema.safeParse(report.head);
  const head = reportHead.success ? reportHead.data : singleHead.success ? singleHead.data : null;
  const checkpoint = checkpointReferenceSchema.safeParse(report.checkpoint);
  const headScopeMatches =
    head !== null &&
    head.org_id === execution.org_id &&
    head.execution_id === execution.id &&
    head.request_id === execution.work_request.request_id &&
    head.action_revision === actionRevision &&
    (head.protocol === 'controller_execution_results_v1'
      ? head.evaluation_id === execution.evaluation_id
      : trialHeadAttempt(head, attempts));
  // Only queued trials wait on capacity; a recorded wait on a stopped execution is stale.
  const capacityExplanation: Status['wait'] =
    input.capacity_wait &&
    trials.queued > 0 &&
    ['queued', 'preparing', 'running'].includes(execution.status)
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
  const cleanupPending = release.pending_receipt > 0 || review_release.pending > 0;
  const reportReady =
    head !== null &&
    checkpoint.success &&
    headScopeMatches &&
    head.manifest_sha256 === checkpoint.data.sha256 &&
    sameJson(head.checkpoint, checkpoint.data) &&
    !cleanupPending;
  const active =
    trials.queued +
    trials.preparing +
    trials.requested +
    trials.running +
    trials.stopping +
    trials.finalizing;
  const activeFinalization =
    cleanupPending ||
    ((execution.status === 'running' || execution.status === 'finalizing') &&
      (waitExplanation !== null || reviewActive));
  const stage: Status['stage'] =
    execution.status === 'unknown'
      ? 'unknown'
      : execution.cancel_requested_at !== null &&
          (release.unreleased > 0 || release.pending_receipt > 0 || active > 0)
        ? 'stopping'
        : trials.running > 0
          ? 'running'
          : trials.stopping > 0
            ? 'stopping'
            : trials.finalizing > 0
              ? 'finalizing'
              : trials.requested > 0
                ? 'requested'
                : trials.preparing > 0 || execution.status === 'preparing'
                  ? 'preparing'
                  : trials.queued > 0
                    ? 'queued'
                    : activeFinalization
                      ? 'finalizing'
                      : execution.status;
  return kubernetesExecutionStatusSchema.parse({
    observed_at: latest([
      ...claimedAt,
      ...startedAt,
      ...stoppedAt,
      ...capturedAt,
      ...releasedAt,
      ...reviewClaimedAt,
      ...reviewLaunchedAt,
      ...reviewCommittedAt,
    ]),
    stage,
    total,
    wait: waitExplanation ?? capacityExplanation,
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
    report: {
      ready: reportReady,
      status: head && reportReady ? head.status : null,
    },
    timings: {
      requested_at: earliest(claimedAt),
      started_at: earliest(startedAt),
      stopped_at: latest(stoppedAt),
      captured_at: latest(capturedAt),
      released_at: latest(releasedAt),
      review_requested_at: earliest(reviewClaimedAt),
      review_started_at: earliest(reviewLaunchedAt),
      review_committed_at: latest(reviewCommittedAt),
    },
  });
};

export const readKubernetesStatus = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: Execution,
) => {
  const attemptRows = (
    await client.execute(sql`SELECT
      e.org_id,e.id AS execution_id,s.trial_id,s.attempt,
      COALESCE(a.request_id,e.current_request_id) AS request_id,
      a.controller_id,COALESCE(a.controller_epoch,0) AS controller_epoch,
      COALESCE(a.status,'queued') AS status,
      to_char(a.claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS claimed_at,
      to_char(a.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS start_granted_at,
      to_char(a.released_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS released_at,
      COALESCE(a.may_have_started,false) AS task_may_have_started,
      a.pod_identity,a.failure AS safe_failure,
      to_char(a.checkpoint_applied_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS capture_checkpoint_applied_at,
      a.checkpoint->>'sha256' AS checkpoint_sha256,
      a.capture->>'state' AS capture_state,
      a.capture->>'sha256' AS capture_sha256,
      a.capture->'stop_proof' AS stop_proof,
      a.capture->'release_proof' AS release_proof,
      a.capture->>'release_receipt_pending' AS release_receipt_pending,
      a.capture->'outcome' AS capture_outcome,
      g.outcome AS saved_outcome,
      ${trialVerdictSql} AS verdict,
      ${unmaterializedDisposition} AS unmaterialized_disposition
      ${selection(
        org,
        evaluation,
        execution.id,
        undefined,
        latestSavedGrade(execution.work_request.action_revision),
      )}`)
  ).rows;
  const attempts = attemptRows
    .filter((row) => row['trial_id'] !== null)
    .map((row) => executionAttemptStatusRowSchema.parse(row));
  const unmaterialized = unmaterializedDispositionSchema.parse(
    attemptRows[0]?.['unmaterialized_disposition'] ?? null,
  );
  const reviews = (
    await client.execute(sql`SELECT
      trial_id,attempt AS attempt,request_id,state,
      automatic_action IS NOT NULL AS automatic,
      automatic_action->>'state' AS action_state,
      checkpoint->>'sha256' AS checkpoint_sha256,
      to_char(claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS claimed_at,
      to_char(launch_granted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS launch_granted_at,
      to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS grade_committed_at,
      reviewer
      FROM malm.trial_actions
      WHERE org_id=${org} AND execution_id=${execution.id} AND request_id=${execution.work_request.request_id}`)
  ).rows.map((row) => executionReviewStatusRowSchema.parse(row));
  const metadataRow = (
    await client.execute(sql`SELECT
      s.result_head,s.checkpoint,
      CASE WHEN s.action->>'failure'='preparation_failed' THEN s.action->'failure_cause' END AS preparation_failure,
      CASE WHEN s.action->>'failure'='release_replaced' THEN s.action->'failure_cause' END AS execution_failure,
      s.capacity_wait
      FROM malm.execution_states s
      JOIN malm.executions e ON e.org_id=s.org_id AND e.id=s.execution_id
      WHERE s.org_id=${org} AND e.evaluation_id=${evaluation} AND s.execution_id=${execution.id}`)
  ).rows[0];
  // The controller writes the first execution_states row when it observes work.
  // Before that the execution is queued with nothing yet reported.
  const metadata = metadataRow ? executionStatusMetadataRowSchema.parse(metadataRow) : null;
  return buildKubernetesStatus({
    execution,
    attempts,
    reviews,
    unmaterialized,
    preparation_failure: metadata?.preparation_failure ?? null,
    execution_failure: metadata?.execution_failure ?? null,
    capacity_wait: metadata?.capacity_wait ?? null,
    report: {
      head: metadata?.result_head ?? null,
      checkpoint: metadata?.checkpoint ?? null,
    },
  });
};
