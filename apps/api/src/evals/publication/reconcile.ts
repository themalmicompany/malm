import { finishWithdrawal } from './service.ts';
import { sql } from 'drizzle-orm';
import type { Database } from '../../database/connection.ts';
import type { publicationRoutes } from './routes.ts';
import { inOrganization } from '../../database/client.ts';
import { pendingPublicationRowSchema } from './publication.schema.ts';
import { promotePublication } from './promote.ts';
import { ApiError } from '@malm/contracts';
import type { ServiceTelemetry } from '../../observability/telemetry.ts';
import { SpanStatusCode } from '@opentelemetry/api';

export const createPublicationReconciler = (
  operator: Database,
  apiPool: Database,
  store: Parameters<typeof publicationRoutes>[2],
  privateBucket: string,
  publicationBucket: string,
  options: Parameters<typeof publicationRoutes>[5],
  telemetry?: ServiceTelemetry,
) => {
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
      const rows = pendingPublicationRowSchema.array().parse(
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
      offset = rows.length === 5 ? offset + 5 : 0;
      for (const row of rows) {
        const span = telemetry?.consumer('publication.reconcile', row.state.traceparent);
        span?.setAttributes({
          'malm.organization.id': row.org_id,
          'malm.evaluation.id': row.evaluation_id,
          'malm.request.id': row.state.request_id,
          ...(row.execution_id ? { 'malm.execution.id': row.execution_id } : {}),
        });
        try {
          const work = async () => {
            const principal = {
              actor: row.state.published_by,
              org_id: row.org_id,
            };
            const tenant: Parameters<typeof promotePublication>[0]['tenant'] = (work) =>
              inOrganization(apiPool, principal, work, true);
            if (row.state.phase === 'pending') {
              await promotePublication({
                store,
                privateBucket,
                publicationBucket,
                orgId: row.org_id,
                evaluationId: row.evaluation_id,
                ...(row.execution_id ? { executionId: row.execution_id } : {}),
                pending: row.state,
                secrets: () =>
                  options.resolveSecrets
                    ? options.resolveSecrets(
                        row.org_id,
                        row.evaluation_id,
                        row.execution_id ?? undefined,
                        row.state.source,
                      )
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
          if (telemetry) {
            await telemetry.run('publication.reconcile', span, work);
          } else {
            await work();
          }
          completed++;
        } catch (error) {
          pending++;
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
        } finally {
          span?.end();
        }
      }
      return { completed, pending };
    } finally {
      running = false;
    }
  };
};
