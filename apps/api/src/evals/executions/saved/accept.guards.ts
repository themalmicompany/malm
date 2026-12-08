import type { z } from 'zod';
import type { Actor, ApiErrorCode } from '@malm/contracts';
import type { workRequestSchema } from '@malm/eval-contracts';
import { admissionRequestSchema, admissionTrialsSchema } from './admission.schema.ts';
import type { AdmissionWorkRow } from './admission.schema.ts';
import { admissionCodes, refusal, type RefusalKey } from './accept.refusal.ts';
import type { AdmissionAction, AdmissionDecisionRow, AdmissionOutcome } from './accept.types.ts';

/** The request fields the guards accept; the route already parsed and hashed them. */
export const admissionInputInvalid = (
  input: {
    request_id: string;
    request_hash: string;
    baseline_sha256: string;
    action_revision: number;
    requested_by: Actor;
  },
  codes: Record<RefusalKey, ApiErrorCode>,
) => (admissionRequestSchema.safeParse(input).success ? null : refusal(codes, 'input'));

/**
 * Render admits no target; grade and review admit at least one trial; every
 * entry names exactly one trial id and attempt, and no trial repeats.
 */
export const selectionShapeInvalid = (action: AdmissionAction, trials: readonly unknown[]) => {
  const codes = admissionCodes(action);
  if (action === 'render' && trials.length !== 0) {
    return refusal(codes, 'selection');
  }
  if (action !== 'render' && trials.length < 1) {
    return refusal(codes, 'selection');
  }
  const parsed = admissionTrialsSchema.safeParse(trials);
  if (
    !parsed.success ||
    new Set(parsed.data.map((trial) => trial.trial_id)).size !== parsed.data.length
  ) {
    return refusal(codes, 'selection');
  }
  return null;
};

const terminal = new Set(['completed', 'failed', 'cancelled']);
const sameCheckpoint = (
  left: AdmissionWorkRow['checkpoint'],
  right: AdmissionWorkRow['checkpoint'],
) =>
  left !== null &&
  right !== null &&
  left.key === right.key &&
  left.bytes === right.bytes &&
  left.sha256 === right.sha256;

type DecisionInput = {
  action: AdmissionAction;
  request_id: string;
  request_hash: string;
  action_revision: number;
  baseline_sha256: string;
  row: AdmissionDecisionRow;
  prior_request: z.infer<typeof workRequestSchema> | null;
};

/** A replayed request id, or one this execution already retired, never starts new work. */
const replayOutcome = (input: DecisionInput): AdmissionOutcome | null => {
  const { action, row, prior_request: prior } = input;
  const codes = admissionCodes(action);
  const same = (request: { action: string; request_hash: string }) =>
    request.action === action && request.request_hash === input.request_hash;
  if (row.request.request_id === input.request_id) {
    if (same(row.request)) {
      return 'current';
    }
    throw refusal(codes, 'conflict');
  }
  if (prior) {
    if (same(prior)) {
      return 'retired';
    }
    throw refusal(codes, 'conflict');
  }
  return null;
};

const resultHeadCurrent = (row: AdmissionDecisionRow, baselineSha256: string) => {
  const head = row.result_head;
  return (
    head !== null &&
    head.request_id === row.request.request_id &&
    head.manifest_sha256 === baselineSha256 &&
    row.checkpoint !== null &&
    sameCheckpoint(head.checkpoint, row.checkpoint)
  );
};

const reportFinishedAtCheckpoint = (row: AdmissionDecisionRow) => {
  const reportAction = row.action;
  if (reportAction?.phase !== 'report' || reportAction.state !== 'finished') {
    return false;
  }
  const final = reportAction.report?.final_checkpoint;
  return final !== null && final !== undefined && sameCheckpoint(final, row.checkpoint);
};

// The deleted `malm.accept_controller_rerun` held a rerun on the execution's live attempts,
// not on saved actions: its guard never read `malm.controller_saved_trials`. Keep that
// behavior, so a queued grade or review does not block an explicit rerun.
const rerunHeld = (row: AdmissionDecisionRow) =>
  !['completed', 'failed', 'cancelled', 'unknown'].includes(row.status) ||
  row.selection.manifest === null ||
  !row.is_materialized ||
  row.preparation === null ||
  row.prepared_image === null ||
  row.output_reserved ||
  row.live_attempt;

const savedStatusHeld = (action: AdmissionAction, row: AdmissionDecisionRow) =>
  !(terminal.has(row.status) || (row.status === 'unknown' && action === 'judge')) ||
  (row.status === 'unknown' && row.automatic_actions);

const savedHeld = (action: AdmissionAction, row: AdmissionDecisionRow) =>
  savedStatusHeld(action, row) ||
  row.selection.manifest === null ||
  (action !== 'render' && !row.is_materialized) ||
  row.output_reserved ||
  row.live_attempt ||
  row.saved_actions_held;

/**
 * The rejecting guards, in the order the deleted database functions ran them.
 * Returns `accepted`, `current` or `retired`, or throws the caller's refusal.
 */
export const admissionDecision = (input: DecisionInput): AdmissionOutcome => {
  const { action, row } = input;
  const codes = admissionCodes(action);
  if (!row.organization_live) {
    throw refusal(codes, 'denied');
  }
  const replay = replayOutcome(input);
  if (replay !== null) {
    return replay;
  }
  const baselineCurrent =
    resultHeadCurrent(row, input.baseline_sha256) && reportFinishedAtCheckpoint(row);
  if (!baselineCurrent || row.request.action_revision !== input.action_revision) {
    throw refusal(codes, 'stale');
  }
  if (action === 'rerun' ? rerunHeld(row) : savedHeld(action, row)) {
    throw refusal(codes, 'held');
  }
  return 'accepted';
};
