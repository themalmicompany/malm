import type { Transaction } from '../../../database/connection.ts';
import type { Actor } from '@malm/contracts';
import {
  admissionDecision,
  admissionInputInvalid,
  selectionShapeInvalid,
} from './accept.guards.ts';
import { planRerun, planSaved } from './accept.plan.ts';
import {
  admissionSelectionInvalid,
  lockAdmissionTrials,
  readAdmissionWorkRow,
  readPriorRequest,
} from './accept.reads.ts';
import { admissionCodes, refusal } from './accept.refusal.ts';
import type {
  AdmissionAction,
  AdmissionContext,
  AdmissionOutcome,
  AdmissionRequest,
} from './accept.types.ts';
import { writeAdmission } from './accept.writes.ts';

type AcceptInput = {
  action: AdmissionAction;
  org: string;
  evaluation: string;
  execution: string;
  body: AdmissionRequest;
  hash: string;
  actor: Actor;
  traceparent?: string | undefined;
};

const rejectInvalidRequest = (input: AcceptInput) => {
  const { action, body } = input;
  const invalidInput = admissionInputInvalid(
    {
      request_id: body.request_id,
      request_hash: input.hash,
      baseline_sha256: body.baseline_sha256,
      action_revision: body.expected_revision,
      requested_by: input.actor,
    },
    admissionCodes(action),
  );
  if (invalidInput) {
    throw invalidInput;
  }
  const invalidSelection = selectionShapeInvalid(action, body.trials);
  if (invalidSelection) {
    throw invalidSelection;
  }
};

/**
 * Accept one saved action or rerun inside the caller's transaction. The guards
 * mirror the deleted `malm.accept_controller_saved` / `malm.accept_controller_rerun`
 * functions; the writes create the request row and the trial work it allocates.
 */
export const acceptControllerAction = async (
  client: Transaction,
  input: AcceptInput,
): Promise<AdmissionOutcome> => {
  const { action, org, evaluation, execution, body, hash } = input;
  const codes = admissionCodes(action);
  rejectInvalidRequest(input);
  const scope = { org, evaluation, execution };
  const row = await readAdmissionWorkRow(client, scope);
  if (!row) {
    throw refusal(codes, 'missing');
  }
  const prior =
    row.request.request_id === body.request_id
      ? null
      : await readPriorRequest(client, scope, body.request_id);
  const outcome = admissionDecision({
    action,
    request_id: body.request_id,
    request_hash: hash,
    action_revision: body.expected_revision,
    baseline_sha256: body.baseline_sha256,
    row,
    prior_request: prior,
  });
  if (outcome !== 'accepted') {
    return outcome;
  }
  const locked = await lockAdmissionTrials(client, scope, body.trials);
  await admissionSelectionInvalid(
    client,
    { action, org, execution, status: row.status, trials: body.trials },
    codes,
  );
  const ctx: AdmissionContext = {
    action,
    scope,
    body,
    hash,
    actor: input.actor,
    traceparent: input.traceparent,
    requestedAt: new Date().toISOString(),
    baseline: { manifest_sha256: body.baseline_sha256, checkpoint: row.checkpoint },
    row,
    locked,
  };
  const plan = action === 'rerun' ? planRerun(ctx) : await planSaved(client, ctx, action);
  await writeAdmission(client, ctx, plan);
  return 'accepted';
};
