import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { ApiError, sameJson, toJsonValue } from '@malm/contracts';
import {
  controllerSavedReviewerSchema,
  kubernetesStopProofSchema,
  trialPodIdentitySchema,
} from '@malm/eval-contracts';
import type { controllerActionClaimSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { withSavedControllerAction, type SavedReviewTarget as Target } from './automatic-judge.ts';
import { controllerReviewerRowSchema } from './saved.schema.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Reviewer = z.infer<typeof controllerSavedReviewerSchema>;
type ReviewerHold = {
  client: Transaction;
  row: z.infer<typeof controllerReviewerRowSchema>;
  eligible: boolean;
};
const stale = () =>
  new ApiError(409, 'REVIEW_GRANT_STALE', 'Retain the original reviewer grant, pod and workspace.');

const withReviewer = <T>(
  pool: Database,
  target: Target,
  work: (hold: ReviewerHold) => Promise<T>,
) =>
  withSavedControllerAction(pool, target, async ({ client, row, action, eligible }) => {
    const { scope, trial } = target;
    if (
      action.automatic_trial_id
        ? action.automatic_trial_id !== trial
        : row.work_request.action !== 'judge'
    ) {
      throw stale();
    }
    const selected = await client.execute(
      sql`SELECT trial_id,attempt AS attempt,grade_id AS grade_id,state,reviewer,checkpoint,request_sha256 FROM malm.trial_actions WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial} FOR UPDATE`,
    );
    return work({ client, row: controllerReviewerRowSchema.parse(selected.rows[0]), eligible });
  });

const save = (client: Transaction, { scope, trial }: Target, reviewer: Reviewer) =>
  client.execute(
    sql`UPDATE malm.trial_actions SET reviewer=${toJsonValue(reviewer)}::jsonb WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial}`,
  );

/** The pinned operation must name this exact review attempt and its own pod. */
const foreignReviewer = (reviewer: Reviewer, { scope, trial }: Target, row: ReviewerHold['row']) =>
  !sameJson(reviewer.operation.scope, {
    org_id: scope.org_id,
    execution_id: scope.execution_id,
    request_id: scope.request_id,
    controller_id: scope.controller_id,
    controller_epoch: scope.action_revision,
    trial_id: trial,
    attempt: row.attempt,
  }) ||
  reviewer.operation.context_id !== row.grade_id ||
  reviewer.operation.intent_id !== reviewer.intent.intent_id ||
  reviewer.intent.pod_name !== 'trial-' + row.grade_id.replaceAll('-', '');

/** A first pin starts from a queued, eligible review with no progress recorded. */
const unpinnable = (reviewer: Reviewer, { row, eligible }: ReviewerHold) =>
  !eligible ||
  row.state !== 'queued' ||
  reviewer.identity ||
  reviewer.placement_requested ||
  reviewer.launch_requested ||
  reviewer.stop_proof ||
  reviewer.release_proof;

export const pinControllerReviewer = (pool: Database, target: Target, input: Reviewer) =>
  withReviewer(pool, target, async (hold) => {
    const { client, row } = hold;
    const reviewer = controllerSavedReviewerSchema.parse(input);
    if (foreignReviewer(reviewer, target, row)) {
      throw stale();
    }
    if (row.reviewer) {
      if (
        !sameJson(row.reviewer.operation, reviewer.operation) ||
        !sameJson(row.reviewer.intent, reviewer.intent)
      ) {
        throw stale();
      }
      return row.reviewer;
    }
    if (unpinnable(reviewer, hold)) {
      throw stale();
    }
    await save(client, target, reviewer);
    return reviewer;
  });

export const requestControllerReviewerPlacement = (pool: Database, scope: Scope, trial: string) =>
  withReviewer(pool, { scope, trial }, async ({ client, row, eligible }) => {
    const reviewer = row.reviewer;
    if (!eligible || row.state !== 'requested' || !reviewer) {
      throw stale();
    }
    if (reviewer.placement_requested) {
      return false;
    }
    await save(client, { scope, trial }, { ...reviewer, placement_requested: true });
    return true;
  });

export const recordControllerReviewerPod = (
  pool: Database,
  target: Target,
  input: z.infer<typeof trialPodIdentitySchema>,
) =>
  withReviewer(pool, target, async ({ client, row }) => {
    const identity = trialPodIdentitySchema.parse(input),
      reviewer = row.reviewer;
    if (
      !reviewer?.placement_requested ||
      identity.name !== reviewer.intent.pod_name ||
      identity.namespace !== reviewer.intent.namespace ||
      (reviewer.identity && !sameJson({ ...identity, ...reviewer.identity }, identity))
    ) {
      throw stale();
    }
    await save(client, target, { ...reviewer, identity });
    return identity;
  });

/** Launch needs a placed, identified reviewer that was never stopped or released. */
const unlaunchable = (reviewer: Reviewer) =>
  !reviewer.placement_requested ||
  !reviewer.identity?.node_uid ||
  !reviewer.identity.volume_uid ||
  reviewer.stop_proof ||
  reviewer.release_proof;

export const grantControllerReviewerLaunch = (pool: Database, scope: Scope, trial: string) =>
  withReviewer(pool, { scope, trial }, async ({ client, row, eligible }) => {
    const reviewer = row.reviewer;
    if (!eligible || row.state !== 'requested' || !reviewer || unlaunchable(reviewer)) {
      throw stale();
    }
    if (reviewer.launch_requested) {
      return false;
    }
    await client.execute(
      sql`UPDATE malm.trial_actions SET reviewer=${toJsonValue({ ...reviewer, launch_requested: true })}::jsonb,launch_granted_at=COALESCE(launch_granted_at,clock_timestamp()) WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial}`,
    );
    return true;
  });

export const stopControllerReviewer = (
  pool: Database,
  target: Target,
  input: z.infer<typeof kubernetesStopProofSchema>,
) =>
  withReviewer(pool, target, async ({ client, row }) => {
    const reviewer = row.reviewer,
      proof = kubernetesStopProofSchema.parse(input);
    if (
      !reviewer?.identity ||
      !sameJson(proof.identity, reviewer.identity) ||
      Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000
    ) {
      throw stale();
    }
    if (reviewer.stop_proof) {
      return reviewer.stop_proof;
    }
    await save(client, target, { ...reviewer, stop_proof: proof });
    return proof;
  });

type ReleaseProof = NonNullable<Reviewer['release_proof']>;

/** A never-launched reviewer may be settled only once its exact absence is proven. */
const unprovenAbsence = (reviewer: Reviewer, input: ReleaseProof & { placement: unknown }) =>
  !reviewer.placement_requested ||
  reviewer.launch_requested ||
  reviewer.stop_proof !== null ||
  input.identity?.node_uid !== undefined ||
  !(input.identity === null
    ? reviewer.identity === null
    : reviewer.identity !== null && sameJson(input.identity, reviewer.identity));

const wrongReleasePod = (reviewer: Reviewer, input: ReleaseProof) =>
  'placement' in input
    ? unprovenAbsence(reviewer, input)
    : !reviewer.identity || !sameJson(input.identity, reviewer.identity);

/**
 * A launched reviewer is released only after its stop, and either its acknowledged verified
 * output or, without an acknowledgement, a grade already closed so its output is abandoned.
 */
const unacknowledgedLaunch = (reviewer: Reviewer, row: ReviewerHold['row'], input: ReleaseProof) =>
  reviewer.launch_requested &&
  (!reviewer.stop_proof ||
    ('acknowledgement_sha256' in input
      ? row.state !== 'verified' || input.acknowledgement_sha256 !== row.checkpoint?.sha256
      : row.state !== 'failed' && row.state !== 'cancelled'));

export const releaseControllerReviewer = (pool: Database, target: Target, input: ReleaseProof) =>
  withReviewer(pool, target, async ({ client, row }) => {
    const reviewer = row.reviewer;
    if (!reviewer || Math.abs(Date.now() - Date.parse(input.observed_at)) > 60000) {
      throw stale();
    }
    if (wrongReleasePod(reviewer, input) || unacknowledgedLaunch(reviewer, row, input)) {
      throw stale();
    }
    if (reviewer.release_proof) {
      return reviewer.release_proof;
    }
    await save(client, target, { ...reviewer, release_proof: input });
    return input;
  });

export const markControllerReviewerUncertain = (pool: Database, scope: Scope, trial: string) =>
  withReviewer(pool, { scope, trial }, async ({ client, row }) => {
    if (!['queued', 'requested', 'unknown'].includes(row.state)) {
      return;
    }
    await client.execute(
      sql`UPDATE malm.trial_actions SET state='unknown' WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial}`,
    );
  });
