import { v5 } from 'uuid';
import { and, eq, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../database/connection.ts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import type { z } from 'zod';
import type { checkpointReferenceSchema, trialSelectionSchema } from '@malm/eval-contracts';
import { controllerActionClaimSchema, analysisSourceIdentity } from '@malm/eval-contracts';
import { analyses } from '../database/tables/analyses.ts';
import { analysisAnchorSchema, analysisRowSchema } from './analysis.schema.ts';
import { analysisPrefix } from './artifacts.ts';
import { scopeControllerConnections } from '../executions/controller/credential-gates.ts';

export const analysisReaderUnsupportedMessage =
  'ANALYSIS_READER_UNSUPPORTED: install the release with ready-source readers and retry.';
export const analysisReadyCancelledMessage =
  'Execution cancellation blocked the ready analysis before model launch.';
/**
 * Non-actionable marker while a restart-interrupted analysis only recovers its recorded output.
 * Admission refuses a new request while the row is `recovery_required`, so it must not offer a
 * resubmit command yet.
 */
export const analysisRestartInterimMessage =
  "Interrupted by a platform restart; recovering the analyst's output.";
/**
 * Recovery marker left when a launched reviewer stopped without recorded output. The next
 * controller rereads this row to recover the original pod's output; no model replay is authorized.
 */
export const analysisOutputRecoveryMessage =
  'Original reviewer output needs recovery; no model replay is authorized.';

/** The installed release names every analysis source kind its readers understand. */
export const analysisReaderInstalled = (
  manifest: { analysis_sources?: readonly string[] | undefined },
  source: 'finalized' | 'ready',
) => source === 'finalized' || manifest.analysis_sources?.includes('ready') === true;

/**
 * A ready job freezes its own model grant; the parent's later cancellation only stops it before
 * the launch. A finalized job keeps its existing analysis-owned cancellation rule.
 */
export const readyAnalysisBlocked = (
  source: z.infer<typeof analysisRowSchema>['source'],
  launched: boolean,
  executionCancelled: boolean,
) => 'kind' in source && executionCancelled && !launched;

export const analysisReviewerContext = (
  scope: Pick<
    z.infer<typeof controllerActionClaimSchema>,
    'org_id' | 'execution_id' | 'request_id'
  >,
) =>
  v5(
    `https://malmhq.com/orgs/${scope.org_id}/executions/${scope.execution_id}/analyses/${scope.request_id}`,
    v5.URL,
  );

export const analysisControllerScope = (
  row: z.infer<typeof analysisRowSchema>,
  controllerId: string,
) =>
  controllerActionClaimSchema.parse({
    org_id: row.org_id,
    evaluation_id: row.evaluation_id,
    execution_id: row.execution_id,
    request_id: row.id,
    controller_id: controllerId,
    action_revision: 1,
  });

export const withAnalysisController = <T>(
  pool: Database,
  scope: z.infer<typeof controllerActionClaimSchema>,
  work: (client: Transaction, row: z.infer<typeof analysisRowSchema>) => Promise<T>,
  options: { exclusiveOrganization?: boolean; settlement?: boolean } = {},
) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    await client.execute(
      options.exclusiveOrganization
        ? sql`SELECT id FROM malm.organizations WHERE id=${scope.org_id} FOR UPDATE`
        : sql`SELECT id FROM malm.organizations WHERE id=${scope.org_id} FOR SHARE`,
    );
    await client.execute(
      sql`SELECT id FROM malm.executions WHERE org_id=${scope.org_id} AND id=${scope.execution_id} FOR SHARE`,
    );
    const found = await client
      .select()
      .from(analyses)
      .where(and(eq(analyses.org_id, scope.org_id), eq(analyses.id, scope.request_id)))
      .for('update');
    const row = analysisRowSchema.parse(found[0]);
    if (
      row.controller_id !== scope.controller_id ||
      row.execution_id !== scope.execution_id ||
      analysisSourceIdentity(row.source).evaluation_id !== scope.evaluation_id ||
      scope.action_revision !== 1 ||
      (!options.settlement &&
        (!row.lease_expires_at || row.lease_expires_at.getTime() <= Date.now()))
    ) {
      throw new ApiError(
        409,
        'ANALYSIS_OWNER_LOST',
        'Analysis ownership expired. Retain its original reviewer and model allocation.',
      );
    }
    return work(client, row);
  });

export const pendingAnalyses = async (pool: Database, controllerId: string) => {
  const candidates = await pool.execute(
    sql`SELECT * FROM malm.pending_controller_analyses(${controllerId}::uuid, 8)`,
  );
  const rows = await Promise.all(
    candidates.rows.map(async (candidate) => {
      const orgId = String(candidate['org_id']);
      const analysisId = String(candidate['analysis_id']);
      return pool.transaction(async (client) => {
        await scopeControllerConnections(client, orgId);
        const found = await client
          .select()
          .from(analyses)
          .where(
            and(
              eq(analyses.org_id, orgId),
              eq(analyses.id, analysisId),
              sql`((${analyses.status}='queued' AND ${analyses.controller_id} IS NULL
              AND EXISTS(SELECT 1 FROM malm.organizations o WHERE o.id=${analyses.org_id} AND o.status='active')) OR
              (${analyses.controller_id}=${controllerId} AND
                (${analyses.status} IN ('preparing','running') OR
                 (${analyses.status} IN ('completed','error','cancelled') AND ${analyses.released_at} IS NULL) OR
                 (${analyses.status}='recovery_required' AND
                  ${analyses.message} IN (${analysisRestartInterimMessage},${analysisOutputRecoveryMessage})))))`,
            ),
          );
        return found[0] ? analysisRowSchema.parse(found[0]) : null;
      });
    }),
  );
  return rows.filter((row) => row !== null);
};

export const claimAnalysis = async (
  pool: Database,
  row: z.infer<typeof analysisRowSchema>,
  controllerId: string,
  artifact: string,
) =>
  pool.transaction(async (client) => {
    await scopeControllerConnections(client, row.org_id);
    const eligible = await client.execute(
      sql`SELECT id FROM malm.organizations WHERE id=${row.org_id} AND ((${row.status}<>'queued') OR (status='active')) FOR SHARE`,
    );
    if (!eligible.rows.length) {
      return null;
    }
    const claimed = await client
      .update(analyses)
      .set({
        controller_id: controllerId,
        artifact_sha256: row.artifact_sha256 ?? artifact,
        lease_expires_at: sql`clock_timestamp()+interval '60 seconds'`,
        ...(row.status === 'queued'
          ? { claimed_at: sql`COALESCE(claimed_at,clock_timestamp())` }
          : {}),
        status: row.status === 'queued' ? 'preparing' : row.status,
        updated_at: new Date(),
      })
      .where(
        and(
          eq(analyses.org_id, row.org_id),
          eq(analyses.id, row.id),
          eq(analyses.status, row.status),
          sql`current_user='malm_controller' AND (${analyses.controller_id} IS NULL OR ${analyses.controller_id}=${controllerId})`,
        ),
      )
      .returning();
    return claimed[0] ? analysisRowSchema.parse(claimed[0]) : null;
  });

/**
 * Settle one queued ready row once when the installed release lacks the ready reader.
 * The guard keeps a concurrent claim or a repeated observation from touching it again.
 */
export const refuseUnsupportedReadyAnalysis = async (
  pool: Database,
  row: Pick<z.infer<typeof analysisRowSchema>, 'org_id' | 'id' | 'source'>,
) => {
  if (!('kind' in row.source)) {
    return false;
  }
  const refused = await pool.transaction(async (client) => {
    await scopeControllerConnections(client, row.org_id);
    return client.execute(sql`UPDATE malm.analyses
      SET status='error',message=${analysisReaderUnsupportedMessage},finished_at=clock_timestamp(),released_at=clock_timestamp(),updated_at=clock_timestamp()
      WHERE org_id=${row.org_id} AND id=${row.id} AND status='queued' AND controller_id IS NULL AND source->>'kind'='ready'
      RETURNING id`);
  });
  return refused.rows.length > 0;
};

/** Read the execution's own cancellation without changing any analysis or execution state. */
export const analysisExecutionCancelled = async (
  pool: Database,
  scope: Pick<z.infer<typeof controllerActionClaimSchema>, 'org_id' | 'execution_id'>,
) => {
  const result = await pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    return client.execute(sql`SELECT cancel_requested_at IS NOT NULL AS cancelled FROM malm.executions
      WHERE org_id=${scope.org_id} AND id=${scope.execution_id}`);
  });
  return result.rows[0]?.['cancelled'] === true;
};

export const renewAnalysis = async (
  pool: Database,
  scope: z.infer<typeof controllerActionClaimSchema>,
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    const renewed = await client
      .update(analyses)
      .set({
        lease_expires_at: sql`clock_timestamp()+interval '60 seconds'`,
        updated_at: new Date(),
      })
      .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)))
      .returning();
    return analysisRowSchema.parse(renewed[0]);
  });

export const reserveAnalysisPublication = (
  pool: Database,
  scope: z.infer<typeof controllerActionClaimSchema>,
  bytes: number,
  operations: number,
) =>
  withAnalysisController(
    pool,
    scope,
    async (client, row) => {
      if (row.status !== 'preparing' || row.cancel_requested_at || row.reviewer?.launch_requested) {
        throw new Error('Analysis publication must be reserved before model launch.');
      }
      if (row.reserved_bytes === bytes && row.reserved_operations === operations) {
        return;
      }
      if (
        row.reserved_bytes ||
        row.reserved_operations ||
        !Number.isSafeInteger(bytes) ||
        bytes < 1 ||
        row.bytes + bytes > 2147483647 ||
        !Number.isSafeInteger(operations) ||
        operations < 1 ||
        row.operations + operations > 10000
      ) {
        throw new Error('Analysis publication exceeds its transfer allowance.');
      }
      await client
        .update(analyses)
        .set({ reserved_bytes: BigInt(bytes), reserved_operations: BigInt(operations) })
        .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
    },
    { exclusiveOrganization: true },
  );

export const grantAnalysisTransfer = (
  pool: Database,
  scope: z.infer<typeof controllerActionClaimSchema>,
  bytes: number,
  operations: number,
  publication = false,
) =>
  withAnalysisController(
    pool,
    scope,
    async (client, row) => {
      const reservedBytes =
        row.reserved_bytes - (publication ? Math.min(bytes, row.reserved_bytes) : 0);
      const reservedOperations =
        row.reserved_operations - (publication ? Math.min(operations, row.reserved_operations) : 0);
      if (
        row.released_at !== null ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        !Number.isSafeInteger(operations) ||
        operations < 1 ||
        row.bytes + bytes + reservedBytes > 2147483647 ||
        row.operations + operations + reservedOperations > 10000
      ) {
        throw new Error(
          'Analysis transfer allowance exhausted. Preserve its acknowledged evidence.',
        );
      }
      await client
        .update(analyses)
        .set({
          bytes: BigInt(row.bytes + bytes),
          operations: BigInt(row.operations + operations),
          reserved_bytes: BigInt(reservedBytes),
          reserved_operations: BigInt(reservedOperations),
        })
        .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
    },
    { exclusiveOrganization: true },
  );

export const freezeAnalysisInput = (
  pool: Database,
  scope: z.infer<typeof controllerActionClaimSchema>,
  hash: string,
  anchor: z.infer<typeof trialSelectionSchema>,
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    // Store only the selection fields; callers may pass a whole trial record.
    const selection = analysisAnchorSchema.parse(anchor);
    if (row.input_sha256) {
      if (
        row.input_sha256 !== hash ||
        canonicalJson(toJsonValue(row.anchor)).hash !== canonicalJson(toJsonValue(selection)).hash
      ) {
        throw new Error('Frozen analysis input changed. Preserve the original capture.');
      }
      // Already frozen; the guard forbids rewriting, even to the same selection.
      return;
    }
    await client
      .update(analyses)
      .set({ input_sha256: hash, anchor: selection })
      .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
  });

export const finishAnalysis = (
  pool: Database,
  scope: z.infer<typeof controllerActionClaimSchema>,
  result: {
    status: 'completed' | 'error' | 'cancelled' | 'recovery_required';
    output?: z.infer<typeof checkpointReferenceSchema>;
    message?: string;
    released?: boolean;
  },
) =>
  withAnalysisController(pool, scope, async (client, row) => {
    if (
      result.status === 'completed' &&
      (!result.output || !row.input_sha256 || row.cancel_requested_at)
    ) {
      throw new Error(
        'Completed analysis requires its exact acknowledged output and no pending cancellation.',
      );
    }
    if (result.output) {
      const prefix = analysisPrefix(row, row.reused_analysis_id ?? row.id);
      if (
        !row.input_sha256 ||
        result.output.key !== `${prefix}/manifests/${result.output.sha256}`
      ) {
        throw new Error(
          'ANALYSIS_OUTPUT_INVALID: Analysis output must belong to its analysis prefix and frozen input.',
        );
      }
    }
    if (
      result.released &&
      row.reviewer?.placement_requested === true &&
      !row.reviewer.release_proof
    ) {
      throw new Error(
        'ANALYSIS_REVIEWER_HELD: Retain analysis storage until its reviewer release is acknowledged.',
      );
    }
    const now = new Date();
    await client
      .update(analyses)
      .set({
        status: result.status,
        output: result.output ?? row.output ?? null,
        message: result.message ?? null,
        finished_at: now,
        ...(result.output && !row.output ? { output_committed_at: sql`clock_timestamp()` } : {}),
        updated_at: now,
        released_at: result.released ? now : row.released_at,
        ...(result.output || result.released
          ? { reserved_bytes: 0n, reserved_operations: 0n }
          : {}),
      })
      .where(and(eq(analyses.org_id, row.org_id), eq(analyses.id, row.id)));
  });

export const analysisOrganizationLive = (
  pool: Database,
  scope: z.infer<typeof controllerActionClaimSchema>,
) =>
  withAnalysisController(pool, scope, async (client) => {
    const result = await client.execute(sql`SELECT status='active' AS live
      FROM malm.organizations WHERE id=${scope.org_id}`);
    return result.rows[0]?.['live'] === true;
  });
