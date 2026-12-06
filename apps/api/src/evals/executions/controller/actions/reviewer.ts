import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { ApiError, sameJson, toJsonValue } from '@malm/contracts';
import {
  controllerSavedReviewerSchema,
  kubernetesStopProofSchema,
  trialPodIdentitySchema,
} from '@malm/eval-contracts';
import type {
  controllerActionClaimSchema,
  controllerExecutionActionSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { withSavedControllerAction } from './automatic-judge.ts';
import { controllerReviewerRowSchema } from './saved.schema.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
const stale = () =>
  new ApiError(409, 'REVIEW_GRANT_STALE', 'Retain the original reviewer grant, pod and workspace.');

const withReviewer = <T>(
  pool: Database,
  scope: Scope,
  trial: string,
  work: (
    client: Transaction,
    row: z.infer<typeof controllerReviewerRowSchema>,
    action: z.infer<typeof controllerExecutionActionSchema>,
    eligible: boolean,
  ) => Promise<T>,
) =>
  withSavedControllerAction(
    pool,
    scope,
    async (client, row, action, eligible) => {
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
      return work(client, controllerReviewerRowSchema.parse(selected.rows[0]), action, eligible);
    },
    trial,
  );

const save = (
  client: Transaction,
  scope: Scope,
  trial: string,
  reviewer: z.infer<typeof controllerSavedReviewerSchema>,
) =>
  client.execute(
    sql`UPDATE malm.trial_actions SET reviewer=${toJsonValue(reviewer)}::jsonb WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial}`,
  );

export const pinControllerReviewer = (
  pool: Database,
  scope: Scope,
  trial: string,
  input: z.infer<typeof controllerSavedReviewerSchema>,
) =>
  withReviewer(pool, scope, trial, async (client, row, _action, eligible) => {
    const reviewer = controllerSavedReviewerSchema.parse(input);
    const expected = {
      org_id: scope.org_id,
      execution_id: scope.execution_id,
      request_id: scope.request_id,
      controller_id: scope.controller_id,
      controller_epoch: scope.action_revision,
      trial_id: trial,
      attempt: row.attempt,
    };
    if (
      !sameJson(reviewer.operation.scope, expected) ||
      reviewer.operation.context_id !== row.grade_id ||
      reviewer.operation.intent_id !== reviewer.intent.intent_id ||
      reviewer.intent.pod_name !== 'trial-' + row.grade_id.replaceAll('-', '')
    ) {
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
    if (
      !eligible ||
      row.state !== 'queued' ||
      reviewer.identity ||
      reviewer.placement_requested ||
      reviewer.launch_requested ||
      reviewer.stop_proof ||
      reviewer.release_proof
    ) {
      throw stale();
    }
    await save(client, scope, trial, reviewer);
    return reviewer;
  });

export const requestControllerReviewerPlacement = (pool: Database, scope: Scope, trial: string) =>
  withReviewer(pool, scope, trial, async (client, row, _action, eligible) => {
    const reviewer = row.reviewer;
    if (!eligible || row.state !== 'requested' || !reviewer) {
      throw stale();
    }
    if (reviewer.placement_requested) {
      return false;
    }
    await save(client, scope, trial, { ...reviewer, placement_requested: true });
    return true;
  });

export const recordControllerReviewerPod = (
  pool: Database,
  scope: Scope,
  trial: string,
  input: z.infer<typeof trialPodIdentitySchema>,
) =>
  withReviewer(pool, scope, trial, async (client, row) => {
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
    await save(client, scope, trial, { ...reviewer, identity });
    return identity;
  });

export const grantControllerReviewerLaunch = (pool: Database, scope: Scope, trial: string) =>
  withReviewer(pool, scope, trial, async (client, row, _action, eligible) => {
    const reviewer = row.reviewer;
    if (
      !eligible ||
      row.state !== 'requested' ||
      !reviewer?.placement_requested ||
      !reviewer.identity?.node_uid ||
      !reviewer.identity.volume_uid ||
      reviewer.stop_proof ||
      reviewer.release_proof
    ) {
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
  scope: Scope,
  trial: string,
  input: z.infer<typeof kubernetesStopProofSchema>,
) =>
  withReviewer(pool, scope, trial, async (client, row) => {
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
    await save(client, scope, trial, { ...reviewer, stop_proof: proof });
    return proof;
  });

export const releaseControllerReviewer = (
  pool: Database,
  scope: Scope,
  trial: string,
  input: NonNullable<z.infer<typeof controllerSavedReviewerSchema>['release_proof']>,
) =>
  withReviewer(pool, scope, trial, async (client, row) => {
    const reviewer = row.reviewer;
    if (!reviewer || Math.abs(Date.now() - Date.parse(input.observed_at)) > 60000) {
      throw stale();
    }
    if ('placement' in input) {
      // A never-launched reviewer may be settled only once its exact absence is proven.
      if (
        !reviewer.placement_requested ||
        reviewer.launch_requested ||
        reviewer.stop_proof !== null ||
        input.identity?.node_uid !== undefined ||
        !(input.identity === null
          ? reviewer.identity === null
          : reviewer.identity !== null && sameJson(input.identity, reviewer.identity))
      ) {
        throw stale();
      }
    } else if (!reviewer.identity || !sameJson(input.identity, reviewer.identity)) {
      throw stale();
    }
    if (
      reviewer.launch_requested &&
      (!reviewer.stop_proof ||
        row.state !== 'verified' ||
        !('acknowledgement_sha256' in input) ||
        input.acknowledgement_sha256 !== row.checkpoint?.sha256)
    ) {
      throw stale();
    }
    if (reviewer.release_proof) {
      return reviewer.release_proof;
    }
    await save(client, scope, trial, { ...reviewer, release_proof: input });
    return input;
  });

export const markControllerReviewerUncertain = (pool: Database, scope: Scope, trial: string) =>
  withReviewer(pool, scope, trial, async (client, row) => {
    if (!['queued', 'requested', 'unknown'].includes(row.state)) {
      return;
    }
    await client.execute(
      sql`UPDATE malm.trial_actions SET state='unknown' WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND request_id=${scope.request_id}::uuid AND trial_id=${trial}`,
    );
  });
