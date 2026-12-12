import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '../../database/connection.ts';
import { sameJson } from '@malm/contracts';
import {
  controllerSavedReviewerSchema,
  sandboxProofSchema,
  sandboxSchema,
} from '@malm/eval-contracts';
import type { controllerActionClaimSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { analyses } from '../database/tables/analyses.ts';
import type { analysisRowSchema } from './analysis.schema.ts';
import { withAnalysisController, analysisReviewerContext } from './controller.ts';
import { sandbox as adapter } from '../executions/controller/sandbox/adapter.ts';
import type { ReviewerRelease } from '../executions/controller/reviewers/owner.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Reviewer = z.infer<typeof controllerSavedReviewerSchema>;
type Row = z.infer<typeof analysisRowSchema>;
type Sandbox = z.infer<typeof sandboxSchema>;
type Proof = z.infer<typeof sandboxProofSchema>;

const reviewerDiffersFromAllocation = (
  row: Row,
  scope: Scope,
  allocation: { trial: string; attempt: number; reviewer: Reviewer },
) => {
  const { trial, attempt, reviewer } = allocation;
  return (
    reviewer.operation.context_id !== analysisReviewerContext(scope) ||
    reviewer.operation.operation !== 'place' ||
    !adapter.plannedFor(reviewer.intent, reviewer.operation) ||
    adapter.artifact(reviewer.intent) !== row.artifact_sha256 ||
    !sameJson(reviewer.operation.scope, {
      org_id: row.org_id,
      execution_id: row.execution_id,
      request_id: row.id,
      controller_id: scope.controller_id,
      controller_epoch: 1,
      trial_id: trial,
      attempt,
    })
  );
};

const keepOriginalReviewer = (original: Reviewer, reviewer: Reviewer) => {
  if (
    !sameJson(original.operation, reviewer.operation) ||
    !sameJson(original.intent, reviewer.intent)
  ) {
    throw new Error('The original analysis reviewer cannot be replaced.');
  }
  return original;
};

const reviewerPastPinning = (row: Row, reviewer: Reviewer) =>
  row.cancel_requested_at ||
  row.status !== 'preparing' ||
  reviewer.identity ||
  reviewer.placement_requested ||
  reviewer.launch_requested ||
  reviewer.stop_proof ||
  reviewer.release_proof;

export const pinAnalysisReviewer = (
  pool: Database,
  scope: Scope,
  { trial, reviewer: value }: { trial: string; reviewer: Reviewer },
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const reviewer = controllerSavedReviewerSchema.parse(value);
    if (
      !row.anchor ||
      row.anchor.trial_id !== trial ||
      reviewerDiffersFromAllocation(row, scope, { trial, attempt: row.anchor.attempt, reviewer })
    ) {
      throw new Error('Analysis reviewer differs from its frozen source and allocation.');
    }
    if (row.reviewer) {
      return keepOriginalReviewer(row.reviewer, reviewer);
    }
    if (reviewerPastPinning(row, reviewer)) {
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

const sandboxDiffersFromPlacement = (reviewer: Reviewer, identity: Sandbox) =>
  !adapter.names(reviewer.intent, identity) ||
  (reviewer.identity && !adapter.refines(reviewer.identity, identity));

export const recordAnalysisSandbox = (
  pool: Database,
  scope: Scope,
  { trial, sandbox: input }: { trial: string; sandbox: Sandbox },
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const identity = sandboxSchema.parse(input);
    const reviewer = row.reviewer;
    if (
      !reviewer?.placement_requested ||
      row.anchor?.trial_id !== trial ||
      sandboxDiffersFromPlacement(reviewer, identity)
    ) {
      throw new Error('Analysis sandbox identity differs from its original placement.');
    }
    await client
      .update(analyses)
      .set({ reviewer: { ...reviewer, identity } })
      .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
    return identity;
  });

/** The reviewer's sandbox is startable and has not launched or settled. */
const reviewerAwaitsLaunch = (reviewer: Reviewer | null): reviewer is Reviewer =>
  !(
    !reviewer?.identity ||
    !adapter.startable(reviewer.identity) ||
    !reviewer.placement_requested ||
    reviewer.launch_requested ||
    reviewer.stop_proof ||
    reviewer.release_proof
  );

const analysisCannotLaunch = (row: Row) =>
  row.cancel_requested_at ||
  row.status !== 'preparing' ||
  !row.reserved_bytes ||
  !row.reserved_operations;

export const launchAnalysisReviewer = (pool: Database, scope: Scope) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const reviewer = row.reviewer;
    const organization = await client.execute(
      sql`SELECT status='active' AS live FROM malm.organizations WHERE id=${scope.org_id}`,
    );
    if (
      organization.rows[0]?.['live'] !== true ||
      !reviewerAwaitsLaunch(reviewer) ||
      analysisCannotLaunch(row)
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
  { trial, proof: input }: { trial: string; proof: Proof },
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const reviewer = row.reviewer,
      proof = sandboxProofSchema.parse(input);
    if (
      !reviewer?.identity ||
      row.anchor?.trial_id !== trial ||
      !adapter.stopped(proof, reviewer.identity) ||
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

const absenceProofUnsettled = (reviewer: Reviewer, proof: Proof) =>
  !reviewer.placement_requested ||
  reviewer.launch_requested ||
  reviewer.stop_proof !== null ||
  !adapter.absent(proof, reviewer.identity) ||
  Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000;

const launchedOutputUnacknowledged = (
  row: Row,
  reviewer: Reviewer,
  acknowledgement: string | null,
) =>
  reviewer.launch_requested &&
  (!reviewer.stop_proof || !row.output || acknowledgement !== row.output.sha256);

const releaseProofUnsettled = (
  row: Row,
  reviewer: Reviewer,
  { proof, acknowledgementSha256 }: { proof: Proof; acknowledgementSha256: string | null },
) =>
  !reviewer.identity ||
  !adapter.released(proof, reviewer.identity, acknowledgementSha256) ||
  Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000 ||
  launchedOutputUnacknowledged(row, reviewer, acknowledgementSha256);

export const releaseAnalysisReviewer = (
  pool: Database,
  scope: Scope,
  { trial, release: input }: { trial: string; release: ReviewerRelease },
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const proof = sandboxProofSchema.parse(input.proof);
    const reviewer = row.reviewer;
    if (!reviewer || row.anchor?.trial_id !== trial) {
      throw new Error('Retain analysis storage until its output and stop are acknowledged.');
    }
    if ('absent' in input) {
      // A never-launched reviewer may be settled only once its exact absence is proven.
      if (absenceProofUnsettled(reviewer, proof)) {
        throw new Error('Retain analysis storage until its output and stop are acknowledged.');
      }
    } else if (
      releaseProofUnsettled(row, reviewer, {
        proof,
        acknowledgementSha256: input.acknowledgementSha256,
      })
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
