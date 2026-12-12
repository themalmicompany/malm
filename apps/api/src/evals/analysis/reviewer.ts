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
import type { analysisRowSchema } from './analysis.schema.ts';
import { withAnalysisController, analysisReviewerContext } from './controller.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Reviewer = z.infer<typeof controllerSavedReviewerSchema>;
type Row = z.infer<typeof analysisRowSchema>;
type PodIdentity = z.infer<typeof trialPodIdentitySchema>;
type AbsenceProof = z.infer<typeof kubernetesAbsenceProofSchema>;

/** The operation places exactly the pinned intent. */
const reviewerOperationDiffersFromIntent = (reviewer: Reviewer) =>
  reviewer.operation.intent_id !== reviewer.intent.intent_id ||
  reviewer.operation.operation !== 'place' ||
  reviewer.operation.environment.image !== reviewer.intent.image ||
  reviewer.operation.environment.namespace !== reviewer.intent.namespace;

const reviewerDiffersFromAllocation = (
  row: Row,
  scope: Scope,
  allocation: { trial: string; attempt: number; reviewer: Reviewer },
) => {
  const { trial, attempt, reviewer } = allocation;
  return (
    reviewer.operation.context_id !== analysisReviewerContext(scope) ||
    reviewerOperationDiffersFromIntent(reviewer) ||
    reviewer.intent.artifact_sha256 !== row.artifact_sha256 ||
    reviewer.intent.pod_name !== 'trial-' + analysisReviewerContext(scope).replaceAll('-', '') ||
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

const podDiffersFromPlacement = (reviewer: Reviewer, identity: PodIdentity) =>
  identity.name !== reviewer.intent.pod_name ||
  identity.namespace !== reviewer.intent.namespace ||
  (reviewer.identity && !sameJson({ ...identity, ...reviewer.identity }, identity));

export const recordAnalysisPod = (
  pool: Database,
  scope: Scope,
  { trial, identity: input }: { trial: string; identity: PodIdentity },
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const identity = trialPodIdentitySchema.parse(input);
    const reviewer = row.reviewer;
    if (
      !reviewer?.placement_requested ||
      row.anchor?.trial_id !== trial ||
      podDiffersFromPlacement(reviewer, identity)
    ) {
      throw new Error('Analysis pod identity differs from its original placement.');
    }
    await client
      .update(analyses)
      .set({ reviewer: { ...reviewer, identity } })
      .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
    return identity;
  });

/** The reviewer's pod is placed on a known node and volume and has not launched or settled. */
const reviewerAwaitsLaunch = (reviewer: Reviewer | null): reviewer is Reviewer =>
  !(
    !reviewer?.identity?.node_uid ||
    !reviewer.identity.volume_uid ||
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
  { trial, proof: input }: { trial: string; proof: z.infer<typeof kubernetesStopProofSchema> },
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

type ReleaseInput =
  | NonNullable<Reviewer['release_proof']>
  | Omit<z.infer<typeof kubernetesReleaseProofSchema>, 'acknowledgement_sha256'>;

const parseReleaseProof = (input: ReleaseInput) =>
  'placement' in input
    ? kubernetesAbsenceProofSchema.parse(input)
    : 'acknowledgement_sha256' in input
      ? kubernetesReleaseProofSchema.parse(input)
      : kubernetesReleaseProofSchema.omit({ acknowledgement_sha256: true }).parse(input);
type ReleaseProof = Exclude<ReturnType<typeof parseReleaseProof>, AbsenceProof>;

const absenceMatchesReviewerIdentity = (reviewer: Reviewer, proof: AbsenceProof) =>
  proof.identity === null
    ? reviewer.identity === null
    : reviewer.identity !== null && sameJson(proof.identity, reviewer.identity);

const absenceProofUnsettled = (reviewer: Reviewer, proof: AbsenceProof) =>
  !reviewer.placement_requested ||
  reviewer.launch_requested ||
  reviewer.stop_proof !== null ||
  proof.identity?.node_uid !== undefined ||
  !absenceMatchesReviewerIdentity(reviewer, proof) ||
  Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000;

const launchedOutputUnacknowledged = (row: Row, reviewer: Reviewer, proof: ReleaseProof) =>
  reviewer.launch_requested &&
  (!reviewer.stop_proof ||
    !row.output ||
    !('acknowledgement_sha256' in proof) ||
    proof.acknowledgement_sha256 !== row.output.sha256);

const releaseProofUnsettled = (row: Row, reviewer: Reviewer, proof: ReleaseProof) =>
  !reviewer.identity ||
  !sameJson(proof.identity, reviewer.identity) ||
  Math.abs(Date.now() - Date.parse(proof.observed_at)) > 60000 ||
  launchedOutputUnacknowledged(row, reviewer, proof);

export const releaseAnalysisReviewer = (
  pool: Database,
  scope: Scope,
  { trial, proof: input }: { trial: string; proof: ReleaseInput },
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const proof = parseReleaseProof(input);
    const reviewer = row.reviewer;
    if (!reviewer || row.anchor?.trial_id !== trial) {
      throw new Error('Retain analysis storage until its output and stop are acknowledged.');
    }
    if ('placement' in proof) {
      // A never-launched reviewer may be settled only once its exact absence is proven.
      if (absenceProofUnsettled(reviewer, proof)) {
        throw new Error('Retain analysis storage until its output and stop are acknowledged.');
      }
    } else if (releaseProofUnsettled(row, reviewer, proof)) {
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
