import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '../../database/connection.ts';
import { sameJson } from '@malm/contracts';
import {
  controllerSavedReviewerSchema,
  kubernetesStopProofSchema,
  trialPodIdentitySchema,
  kubernetesReleaseProofSchema,
  kubernetesAbsenceProofSchema,
} from '@malm/eval-contracts';
import type { controllerActionClaimSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { analyses } from '../database/tables/analyses.ts';
import { withAnalysisController, analysisReviewerContext } from './controller.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Reviewer = z.infer<typeof controllerSavedReviewerSchema>;

export const pinAnalysisReviewer = (pool: Database, scope: Scope, trial: string, value: Reviewer) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const reviewer = controllerSavedReviewerSchema.parse(value);
    if (
      !row.anchor ||
      row.anchor.trial_id !== trial ||
      reviewer.operation.context_id !== analysisReviewerContext(scope) ||
      reviewer.operation.intent_id !== reviewer.intent.intent_id ||
      reviewer.operation.operation !== 'place' ||
      reviewer.operation.environment.image !== reviewer.intent.image ||
      reviewer.operation.environment.namespace !== reviewer.intent.namespace ||
      reviewer.intent.artifact_sha256 !== row.artifact_sha256 ||
      reviewer.intent.pod_name !== 'trial-' + analysisReviewerContext(scope).replaceAll('-', '') ||
      !sameJson(reviewer.operation.scope, {
        org_id: row.org_id,
        execution_id: row.execution_id,
        request_id: row.id,
        controller_id: scope.controller_id,
        controller_epoch: 1,
        trial_id: trial,
        attempt: row.anchor.attempt,
      })
    ) {
      throw new Error('Analysis reviewer differs from its frozen source and allocation.');
    }
    if (row.reviewer) {
      if (
        !sameJson(row.reviewer.operation, reviewer.operation) ||
        !sameJson(row.reviewer.intent, reviewer.intent)
      ) {
        throw new Error('The original analysis reviewer cannot be replaced.');
      }
      return row.reviewer;
    }
    if (
      row.cancel_requested_at ||
      row.status !== 'preparing' ||
      reviewer.identity ||
      reviewer.placement_requested ||
      reviewer.launch_requested ||
      reviewer.stop_proof ||
      reviewer.release_proof
    ) {
      throw new Error('Analysis reviewer may only be pinned before placement.');
    }
    await client
      .update(analyses)
      .set({ reviewer })
      .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
    return reviewer;
  });

export const requestAnalysisPlacement = (pool: Database, scope: Scope, trial: string) =>
  withAnalysisController(
    pool,
    scope,
    async (client, row) => {
      const reviewer = row.reviewer;
      if (
        !reviewer ||
        row.anchor?.trial_id !== trial ||
        row.cancel_requested_at ||
        row.status !== 'preparing'
      ) {
        throw new Error('Analysis placement is no longer authorized.');
      }
      if (reviewer.placement_requested) {
        return false;
      }
      await client
        .update(analyses)
        .set({ reviewer: { ...reviewer, placement_requested: true } })
        .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
      return true;
    },
    { exclusiveOrganization: true },
  );

export const recordAnalysisPod = (
  pool: Database,
  scope: Scope,
  trial: string,
  input: z.infer<typeof trialPodIdentitySchema>,
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const identity = trialPodIdentitySchema.parse(input);
    const reviewer = row.reviewer;
    if (
      !reviewer?.placement_requested ||
      row.anchor?.trial_id !== trial ||
      identity.name !== reviewer.intent.pod_name ||
      identity.namespace !== reviewer.intent.namespace ||
      (reviewer.identity && !sameJson({ ...identity, ...reviewer.identity }, identity))
    ) {
      throw new Error('Analysis pod identity differs from its original placement.');
    }
    await client
      .update(analyses)
      .set({ reviewer: { ...reviewer, identity } })
      .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
    return identity;
  });

export const launchAnalysisReviewer = (pool: Database, scope: Scope) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const reviewer = row.reviewer;
    const organization = await client.execute(
      sql`SELECT status='active' AS live FROM malm.organizations WHERE id=${scope.org_id}`,
    );
    if (
      organization.rows[0]?.['live'] !== true ||
      !reviewer?.identity?.node_uid ||
      !reviewer.identity.volume_uid ||
      !reviewer.placement_requested ||
      reviewer.launch_requested ||
      reviewer.stop_proof ||
      reviewer.release_proof ||
      row.cancel_requested_at ||
      row.status !== 'preparing' ||
      !row.reserved_bytes ||
      !row.reserved_operations
    ) {
      throw new Error('The analysis launch is unavailable or may already have occurred.');
    }
    await client
      .update(analyses)
      .set({
        status: 'running',
        reviewer: { ...reviewer, launch_requested: true },
        launch_granted_at: sql`COALESCE(launch_granted_at,clock_timestamp())`,
      })
      .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
  });

export const stopAnalysisReviewer = (
  pool: Database,
  scope: Scope,
  trial: string,
  input: z.infer<typeof kubernetesStopProofSchema>,
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const reviewer = row.reviewer,
      proof = kubernetesStopProofSchema.parse(input);
    if (
      !reviewer?.identity ||
      row.anchor?.trial_id !== trial ||
      !sameJson(proof.identity, reviewer.identity) ||
      Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000
    ) {
      throw new Error('Analysis stop needs a fresh proof for the original pod.');
    }
    await client
      .update(analyses)
      .set({ reviewer: { ...reviewer, stop_proof: reviewer.stop_proof ?? proof } })
      .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
    return proof;
  });

export const releaseAnalysisReviewer = (
  pool: Database,
  scope: Scope,
  trial: string,
  input:
    | NonNullable<Reviewer['release_proof']>
    | Omit<z.infer<typeof kubernetesReleaseProofSchema>, 'acknowledgement_sha256'>,
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const proof =
      'placement' in input
        ? kubernetesAbsenceProofSchema.parse(input)
        : 'acknowledgement_sha256' in input
          ? kubernetesReleaseProofSchema.parse(input)
          : kubernetesReleaseProofSchema.omit({ acknowledgement_sha256: true }).parse(input);
    const reviewer = row.reviewer;
    if (!reviewer || row.anchor?.trial_id !== trial) {
      throw new Error('Retain analysis storage until its output and stop are acknowledged.');
    }
    if ('placement' in proof) {
      // A never-launched reviewer may be settled only once its exact absence is proven.
      if (
        !reviewer.placement_requested ||
        reviewer.launch_requested ||
        reviewer.stop_proof !== null ||
        proof.identity?.node_uid !== undefined ||
        !(proof.identity === null
          ? reviewer.identity === null
          : reviewer.identity !== null && sameJson(proof.identity, reviewer.identity)) ||
        Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000
      ) {
        throw new Error('Retain analysis storage until its output and stop are acknowledged.');
      }
    } else if (
      !reviewer.identity ||
      !sameJson(proof.identity, reviewer.identity) ||
      Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000 ||
      (reviewer.launch_requested &&
        (!reviewer.stop_proof ||
          !row.output ||
          !('acknowledgement_sha256' in proof) ||
          proof.acknowledgement_sha256 !== row.output.sha256))
    ) {
      throw new Error('Retain analysis storage until its output and stop are acknowledged.');
    }
    if (reviewer.release_proof) {
      return reviewer.release_proof;
    }
    await client
      .update(analyses)
      .set({
        released_at: new Date(),
        reviewer: { ...reviewer, release_proof: proof },
      })
      .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
    return proof;
  });
