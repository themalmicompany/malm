import { finishWithdrawal } from './service.ts';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from '../../database/connection.ts';
import type { publicationRoutes } from './routes.ts';
import { inOrganization } from '../../database/client.ts';
import { pendingPublicationRowSchema } from './publication.schema.ts';
import { promotePublication } from './promote.ts';
import { ApiError } from '@malm/contracts';
import type { ServiceTelemetry } from '../../observability/telemetry.ts';
import { SpanStatusCode, type Span } from '@opentelemetry/api';

type ReconcilerInput = {
  operator: Database;
  apiPool: Database;
  store: Parameters<typeof publicationRoutes>[2]['store'];
  privateBucket: string;
  publicationBucket: string;
  options: Pick<Parameters<typeof publicationRoutes>[2], 'resolveSecrets' | 'purge'>;
  telemetry?: ServiceTelemetry;
};
type PendingRow = z.infer<typeof pendingPublicationRowSchema>;

const readPendingRows = async (operator: Database, offset: number) =>
  pendingPublicationRowSchema.array().parse(
    (
      await operator.execute(sql`
        SELECT p.id AS publication_id,p.org_id,x.evaluation_id,p.subject_id AS execution_id,p.slug,p.state
        FROM malm.publications p
        JOIN malm.organizations o ON o.id=p.org_id
        JOIN malm.executions x ON x.org_id=p.org_id AND x.id=p.subject_id
        WHERE p.subject_kind='execution' AND o.status='active'
          AND p.state->>'phase' IN ('pending','purge_pending')
        UNION ALL
        SELECT p.id AS publication_id,p.org_id,p.subject_id,NULL,p.slug,p.state
        FROM malm.publications p
        JOIN malm.organizations o ON o.id=p.org_id
        WHERE p.subject_kind='evaluation' AND o.status='active'
          AND p.state->>'phase' IN ('pending','purge_pending')
        ORDER BY org_id,evaluation_id,execution_id LIMIT 5 OFFSET ${offset}
      `)
    ).rows,
  );

/** Promote a pending row, or purge and finish a withdrawal left purge_pending. */
const reconcileRow = async (input: ReconcilerInput, row: PendingRow) => {
  const { options } = input;
  const principal = {
    actor: row.state.published_by,
    org_id: row.org_id,
  };
  const tenant: Parameters<typeof promotePublication>[0]['tenant'] = (work) =>
    inOrganization(input.apiPool, principal, work, true);
  if (row.state.phase === 'pending') {
    await promotePublication({
      store: input.store,
      privateBucket: input.privateBucket,
      publicationBucket: input.publicationBucket,
      orgId: row.org_id,
      evaluationId: row.evaluation_id,
      ...(row.execution_id ? { executionId: row.execution_id } : {}),
      pending: row.state,
      secrets: () =>
        options.resolveSecrets
          ? options.resolveSecrets({
              orgId: row.org_id,
              evaluationId: row.evaluation_id,
              ...(row.execution_id ? { executionId: row.execution_id } : {}),
              source: row.state.source,
            })
          : Promise.reject(new Error('Publication secret resolver is required.')),
      tenant,
    });
  } else {
    await options.purge([`/v1/public/publications/${row.slug}`]);
    await tenant((client, org) =>
      finishWithdrawal(client, org, {
        publicationId: row.publication_id,
        requestId: row.state.request_id,
      }),
    );
  }
};

const logPending = (row: PendingRow, span: Span | undefined, error: unknown) => {
  span?.setStatus({ code: SpanStatusCode.ERROR });
  console.error(
    JSON.stringify({
      event: 'publication_reconciliation_pending',
      organization_id: row.org_id,
      evaluation_id: row.evaluation_id,
      execution_id: row.execution_id,
      trace_id: span?.spanContext().traceId,
      span_id: span?.spanContext().spanId,
      request_id: row.state.request_id,
      code: error instanceof ApiError ? error.code : 'PUBLICATION_RETRY_PENDING',
      action: 'retry_publication_without_rerunning_evaluation',
    }),
  );
};

/** Reconcile one row in its own span; true when it completed, false when it stays pending. */
const reconcileTraced = async (input: ReconcilerInput, row: PendingRow) => {
  const { telemetry } = input;
  const span = telemetry?.consumer('publication.reconcile', row.state.traceparent);
  span?.setAttributes({
    'malm.organization.id': row.org_id,
    'malm.evaluation.id': row.evaluation_id,
    'malm.request.id': row.state.request_id,
    ...(row.execution_id ? { 'malm.execution.id': row.execution_id } : {}),
  });
  try {
    const work = () => reconcileRow(input, row);
    if (telemetry) {
      await telemetry.run('publication.reconcile', span, work);
    } else {
      await work();
    }
    return true;
  } catch (error) {
    logPending(row, span, error);
    return false;
  } finally {
    span?.end();
  }
};

export const createPublicationReconciler = (input: ReconcilerInput) => {
  let running = false;
  let offset = 0;
  return async () => {
    if (running) {
      return { completed: 0, pending: 0 };
    }
    running = true;
    let completed = 0;
    let pending = 0;
    try {
      const rows = await readPendingRows(input.operator, offset);
      offset = rows.length === 5 ? offset + 5 : 0;
      for (const row of rows) {
        if (await reconcileTraced(input, row)) {
          completed++;
        } else {
          pending++;
        }
      }
      return { completed, pending };
    } finally {
      running = false;
    }
  };
};
