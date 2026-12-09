import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { canonicalJson, sameJson, toJsonValue } from '@malm/contracts';
import {
  controllerActionClaimSchema,
  type controllerExecutionActionSchema,
  controllerSavedTrialHeadSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import {
  persistSavedAction,
  withSavedControllerAction,
  type SavedActionHold,
  type SavedActionTarget,
} from './automatic-judge.ts';
import { staleSavedAction as stale } from './saved.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Action = z.infer<typeof controllerExecutionActionSchema>;
type Head = z.infer<typeof controllerSavedTrialHeadSchema>;
type Charge = { bytes: number; operations: number };

const chargeInRange = ({ bytes, operations }: Charge) =>
  Number.isSafeInteger(bytes) &&
  bytes >= 0 &&
  Number.isSafeInteger(operations) &&
  operations >= 1 &&
  operations <= 3;

/** Every source read and output attempt is charged before leaving the organization lock. */
const requireTransferShape = (action: Action, charge: Charge) => {
  if (
    action.phase !== 'saved' ||
    action.state === 'finished' ||
    !action.saved ||
    !chargeInRange(charge)
  ) {
    throw stale();
  }
};

const chargeSavedTransfer = async (
  { client, action, owner }: SavedActionHold,
  scope: Scope,
  { bytes, operations }: Charge,
) => {
  if (action.automatic_trial_id && owner.source !== 'action') {
    await persistSavedAction(client, scope, {
      owner,
      action: { ...action, saved: { active: true } },
    });
    await client.execute(
      sql`UPDATE malm.execution_states SET uploaded_bytes=uploaded_bytes+${bytes},upload_operations=upload_operations+${operations},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
    return;
  }
  await client.execute(
    sql`UPDATE malm.execution_states SET action=${toJsonValue({ ...action, saved: { active: true } })}::jsonb,uploaded_bytes=uploaded_bytes+${bytes},upload_operations=upload_operations+${operations},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
  );
};

/** Recovery stays under the review's original sealed invocation fingerprint. */
const requireOriginalInvocation = async (
  client: Transaction,
  { scope, trial }: { scope: Scope; trial: string },
  invocation: string,
) => {
  const original = await client.execute(
    sql`SELECT request_sha256 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial} FOR UPDATE`,
  );
  if (!/^[a-f0-9]{64}$/u.test(invocation) || original.rows[0]?.['request_sha256'] !== invocation) {
    throw stale();
  }
};

export const grantControllerSavedTransfer = (
  pool: Database,
  target: SavedActionTarget,
  charge: Charge,
) =>
  withSavedControllerAction(pool, target, async (hold) => {
    const { action, eligible, owner } = hold;
    const { trial } = target;
    requireTransferShape(action, charge);
    if (
      action.automatic_trial_id &&
      (!eligible || !trial || owner.source === 'action' || owner.trial_id !== trial)
    ) {
      throw stale();
    }
    await chargeSavedTransfer(hold, target.scope, charge);
  });

/**
 * A recovered original output is charged only to its own review, under the original request
 * and sealed invocation fingerprints. It grants no launch or model authorization.
 */
export const recoverControllerSavedTransfer = (
  pool: Database,
  target: { scope: Scope; trial: string },
  { invocation, ...charge }: Charge & { invocation: string },
) =>
  withSavedControllerAction(pool, target, async (hold) => {
    const { client, action, owner } = hold;
    requireTransferShape(action, charge);
    if (
      !action.automatic_trial_id ||
      owner.source === 'action' ||
      owner.trial_id !== target.trial ||
      action.state !== 'unknown' ||
      !action.request_sha256
    ) {
      throw stale();
    }
    await requireOriginalInvocation(client, target, invocation);
    await chargeSavedTransfer(hold, target.scope, charge);
  });

/** Automatic reviews grade only their own trial; other work must be a grade or review request. */
const gradeOutsideWork = ({ row, action, owner }: SavedActionHold, trial: string) =>
  action.automatic_trial_id
    ? action.automatic_trial_id !== trial || owner.source === 'action'
    : !['grade', 'judge'].includes(row.work_request.action);

const saveRequestedAction = async (
  { client, action, owner }: SavedActionHold,
  scope: Scope,
  next: Action,
) => {
  if (action.automatic_trial_id && owner.source !== 'action') {
    await persistSavedAction(client, scope, { owner, action: next });
    return;
  }
  await client.execute(
    sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
  );
};

export const grantControllerSavedGrade = (
  pool: Database,
  target: { scope: Scope; trial: string },
  fingerprint: string,
) =>
  withSavedControllerAction(pool, target, async (hold) => {
    const { client, row, action, eligible } = hold;
    const { scope, trial } = target;
    if (
      !/^[a-f0-9]{64}$/u.test(fingerprint) ||
      action.phase !== 'saved' ||
      gradeOutsideWork(hold, trial) ||
      !eligible
    ) {
      throw stale();
    }
    const selected = await client.execute(
      sql`SELECT state,request_sha256 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial} FOR UPDATE`,
    );
    if (selected.rows[0]?.['state'] !== 'queued') {
      return false;
    }
    await saveRequestedAction(hold, scope, {
      ...action,
      state: 'requested' as const,
      request_sha256: canonicalJson(toJsonValue(row.work_request)).hash,
    });
    await client.execute(
      sql`UPDATE malm.trial_actions SET state='requested',request_sha256=${fingerprint} WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial}`,
    );
    return true;
  });

const commitSavedHead = async (client: Transaction, scope: Scope, head: Head) => {
  if (!sameJson(controllerActionClaimSchema.strip().parse(head), scope)) {
    throw stale();
  }
  const existing = await client.execute(
    sql`SELECT outcome FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${head.trial_id} AND attempt=${head.attempt} AND native_checkpoint->>'sha256'=${head.source_sha256} FOR UPDATE`,
  );
  if (!existing.rows.length) {
    throw stale();
  }
  const prior = existing.rows[0]?.['outcome'];
  if (prior) {
    if (!sameJson(controllerSavedTrialHeadSchema.parse(prior), head)) {
      throw stale();
    }
    return;
  }
  const updated = await client.execute(
    sql`UPDATE malm.trial_actions SET state='verified',checkpoint=${toJsonValue(head.checkpoint)}::jsonb,outcome=${toJsonValue(head)}::jsonb,committed_at=COALESCE(committed_at,clock_timestamp()) WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${head.trial_id} AND state IN ('requested','unknown') RETURNING trial_id`,
  );
  if (!updated.rows.length) {
    throw stale();
  }
};

export const commitControllerSavedGrade = (pool: Database, scope: Scope, input: Head) =>
  withSavedControllerAction(
    pool,
    { scope, trial: input.trial_id },
    async ({ client, action, eligible, owner }) => {
      const head = controllerSavedTrialHeadSchema.parse(input);
      if (
        (action.automatic_trial_id &&
          (action.automatic_trial_id !== head.trial_id ||
            owner.source === 'action' ||
            !eligible)) ||
        !sameJson(controllerActionClaimSchema.strip().parse(head), scope)
      ) {
        throw stale();
      }
      await commitSavedHead(client, scope, head);
    },
  );

/**
 * A recovered verified receipt is committed only to its own review, under the original request
 * and sealed invocation fingerprints. It grants no launch or model authorization.
 */
export const recoverControllerSavedGrade = (
  pool: Database,
  scope: Scope,
  { head: input, invocation }: { head: Head; invocation: string },
) =>
  withSavedControllerAction(
    pool,
    { scope, trial: input.trial_id },
    async ({ client, action, owner }) => {
      const head = controllerSavedTrialHeadSchema.parse(input);
      if (
        !action.automatic_trial_id ||
        owner.source === 'action' ||
        owner.trial_id !== head.trial_id ||
        action.state !== 'unknown' ||
        !sameJson(controllerActionClaimSchema.strip().parse(head), scope) ||
        !action.request_sha256
      ) {
        throw stale();
      }
      await requireOriginalInvocation(client, { scope, trial: head.trial_id }, invocation);
      await commitSavedHead(client, scope, head);
    },
  );

export const closeControllerSavedGrade = (
  pool: Database,
  target: { scope: Scope; trial: string },
  status: 'failed' | 'cancelled',
) =>
  withSavedControllerAction(pool, target, async ({ client, action }) => {
    const { scope, trial } = target;
    if (action.automatic_trial_id && action.automatic_trial_id !== trial) {
      throw stale();
    }
    await client.execute(
      sql`UPDATE malm.trial_actions SET state=${status} WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial} AND state IN ('queued','requested','unknown')`,
    );
  });
