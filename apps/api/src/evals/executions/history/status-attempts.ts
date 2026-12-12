import {
  controllerLaunchAbandonedCause,
  controllerNoStartProofSchema,
  controllerSavedTrialHeadSchema,
  controllerTrialExecutionFailureSchema,
  controllerTrialFailureSchema,
  controllerTrialVerdictSchema,
  sandboxProofSchema,
  sandboxSchema,
  type kubernetesExecutionStatusSchema,
} from '@malm/eval-contracts';
import { controllerInterruptionSchema } from '../controller/ownership.schema.ts';
import { sandbox as adapter } from '../controller/sandbox/adapter.ts';
import type { z } from 'zod';
import type { ExecutionAttemptStatusRow } from './status.schema.ts';
import type { classifyUnmaterialized } from './trials.ts';

type Attempt = ExecutionAttemptStatusRow;
type Status = z.infer<typeof kubernetesExecutionStatusSchema>;
type Classification = {
  stage: Status['stage'];
  capture: keyof Status['capture'];
  stop: keyof Status['stop'];
  release: keyof Status['release'];
  wait: 'missing' | 'capture' | 'release' | null;
  stoppedAt: string | null;
  capturedAt: string | null;
};
type NoStartScope = z.infer<typeof controllerNoStartProofSchema>['scope'];

export const attemptKey = (trialId: string, attempt: number) =>
  `${trialId}\u0000${String(attempt)}`;

const noStartScopeMatches = (scope: NoStartScope, attempt: Attempt) =>
  scope.org_id === attempt.org_id &&
  scope.execution_id === attempt.execution_id &&
  scope.trial_id === attempt.trial_id &&
  scope.attempt === attempt.attempt &&
  scope.request_id === attempt.request_id &&
  scope.controller_id === attempt.controller_id &&
  scope.controller_epoch === attempt.controller_epoch;

const noStart = (attempt: Attempt) => {
  const proof = controllerNoStartProofSchema.safeParse(attempt.safe_failure);
  return (
    !attempt.task_may_have_started &&
    proof.success &&
    attempt.controller_id !== null &&
    noStartScopeMatches(proof.data.scope, attempt)
  );
};

/** Status only reports what a record proves; an unreadable record proves nothing. */
export const proves = (check: () => boolean) => {
  try {
    return check();
  } catch {
    return false;
  }
};

const verifiedStop = (attempt: Attempt) => {
  const identity = sandboxSchema.safeParse(attempt.sandbox);
  const proof = sandboxProofSchema.safeParse(attempt.stop_proof);
  return (
    attempt.task_may_have_started &&
    identity.success &&
    proof.success &&
    proves(() => adapter.stopped(proof.data, identity.data))
  );
};

const verifiedRelease = (attempt: Attempt, pending: boolean) => {
  const identity = sandboxSchema.safeParse(attempt.sandbox);
  const proof = sandboxProofSchema.safeParse(attempt.release_proof);
  const acknowledgement = attempt.capture_sha256;
  return (
    attempt.released_at !== null &&
    attempt.capture_state === 'applied' &&
    !pending &&
    identity.success &&
    proof.success &&
    acknowledgement !== null &&
    proves(() => adapter.released(proof.data, identity.data, acknowledgement))
  );
};

/** The recorded cause of one terminal launch or trial failure; a lost cause still names itself. */
export const trialFailure = (attempt: Attempt) => {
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

const releaseState = (
  attempt: Attempt,
  pending: boolean,
  notStarted: boolean,
): Classification['release'] =>
  attempt.released_at === null
    ? 'unreleased'
    : pending
      ? 'pending_receipt'
      : verifiedRelease(attempt, pending)
        ? 'verified'
        : notStarted
          ? 'not_started'
          : 'unverified';

const waitState = (attempt: Attempt, applied: boolean, stopped: boolean): Classification['wait'] =>
  attempt.controller_id === null || attempt.released_at !== null
    ? null
    : applied
      ? 'release'
      : stopped
        ? 'capture'
        : ['preparing', 'running'].includes(attempt.status)
          ? null
          : 'missing';

const classified = (attempt: Attempt): Classification => {
  const notStarted = noStart(attempt);
  const stopped = verifiedStop(attempt);
  const pending = attempt.release_receipt_pending === 'true';
  const applied = attempt.capture_state === 'applied';
  return {
    stage: trialStage(attempt),
    capture: applied ? 'complete' : stopped ? 'pending' : 'unavailable',
    stop: stopped ? 'verified' : notStarted ? 'not_started' : 'unverified',
    release: releaseState(attempt, pending, notStarted),
    wait: waitState(attempt, applied, stopped),
    stoppedAt: stopped ? sandboxProofSchema.parse(attempt.stop_proof).observed_at : null,
    capturedAt: applied ? attempt.capture_checkpoint_applied_at : null,
  };
};

/** Tallies materialized attempts and unmaterialized trials into the status counters. */
export const countAttempts = (
  attempts: Attempt[],
  unmaterialized: ReturnType<typeof classifyUnmaterialized>,
) => {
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
  return {
    trials,
    capture,
    stop,
    release,
    wait,
    times: { stoppedAt, capturedAt, releasedAt, claimedAt, startedAt },
  };
};

export const verdictCounts = (attempts: Attempt[], total: number) => {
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
