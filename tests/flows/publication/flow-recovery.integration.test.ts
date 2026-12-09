import { describe, expect, test, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { parseJson } from '@malm/contracts';
import { publicPublicationSchema } from '@malm/eval-contracts';
import { createPublicationReconciler } from '../../../apps/api/src/evals/publication/reconcile.ts';
import { dbUrl } from '../../support/disposable-postgres.fixture.ts';
import {
  iso,
  keyId,
  parseBody,
  privateBucket,
  promotionResponseSchema,
  publicationBucket,
  traceparent,
  usePublicationFlow,
} from './flow.fixture.ts';

describe.skipIf(!dbUrl)('publication replay and recovery over real PostgreSQL', () => {
  const flow = usePublicationFlow();
  const {
    s3,
    resolveSecrets,
    stateOf,
    seedEvaluation,
    expectedPublic,
    seedReportExecution,
    reportUrl,
  } = flow;

  test('replays an admitted publication without rewriting objects', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const first = await flow.servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(flow.orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(first.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, first)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'published',
    });
    const writes = s3().puts.map((put) => ({ ...put }));

    const replayed = await flow.servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(flow.orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(replayed.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, replayed)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'published',
    });
    expect(s3().puts).toStrictEqual(writes);
  });

  test('resumes an interrupted promotion through the reconciler', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    // Without a secret resolver the route admits the publication and stops.
    const admitted = await flow.admitOnly.publicApi.inject({
      method: 'POST',
      url: reportUrl(flow.orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(admitted.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, admitted)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'pending',
    });

    const pendingResponse = await flow.servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(flow.orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    const pendingState = stateOf(pendingResponse, report.slug);
    expect(pendingState).toStrictEqual({
      public_slug: report.slug,
      publication: {
        request_id: report.approval.request_id,
        phase: 'pending',
        approval: report.approval,
        approved: null,
        source: report.manifestRef,
        traceparent: pendingState.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: pendingState.publication.requested_at,
        published_at: null,
      },
    });
    expect(pendingState.publication.traceparent).toMatch(traceparent);
    expect(pendingState.publication.requested_at).toMatch(iso);

    // Replaying the admitted request must not admit it again.
    const pendingReplay = await flow.admitOnly.publicApi.inject({
      method: 'POST',
      url: reportUrl(flow.orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(pendingReplay.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, pendingReplay)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'pending',
    });
    const replayedState = await flow.servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(flow.orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(stateOf(replayedState, report.slug)).toStrictEqual(pendingState);

    const reconcile = createPublicationReconciler({
      operator: flow.operator,
      apiPool: flow.api,
      store: s3().store,
      privateBucket,
      publicationBucket,
      options: {
        resolveSecrets,
        purge: () => Promise.resolve(),
      },
    });
    await expect(reconcile()).resolves.toStrictEqual({ completed: 1, pending: 0 });

    const publishedState = await flow.servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(flow.orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(publishedState.statusCode).toBe(200);
    const publishedBody = stateOf(publishedState, report.slug);
    expect(publishedBody).toStrictEqual({
      public_slug: report.slug,
      publication: {
        request_id: report.approval.request_id,
        phase: 'published',
        approval: report.approval,
        approved: report.expectedApproved,
        source: report.manifestRef,
        traceparent: publishedBody.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: pendingState.publication.requested_at,
        published_at: publishedBody.publication.published_at,
      },
    });
    expect(publishedBody.publication.traceparent).toMatch(traceparent);
    expect(publishedBody.publication.published_at).toMatch(iso);

    const publicReport = await flow.servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}`,
    });
    expect(publicReport.statusCode).toBe(200);
    expect(parseBody(publicPublicationSchema, publicReport)).toStrictEqual(expectedPublic(report));
  });

  test('finishes a withdrawal left purge_pending through the reconciler', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const published = await flow.servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(flow.orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(published.statusCode).toBe(200);
    // A withdrawal whose CDN purge failed leaves the row purge_pending for the reconciler.
    await flow.admin.execute(
      sql`UPDATE malm.publications SET state = state || '{"phase":"purge_pending"}'::jsonb
        WHERE org_id=${flow.orgA} AND slug=${report.slug}`,
    );
    const purged: string[][] = [];
    const reconcile = createPublicationReconciler({
      operator: flow.operator,
      apiPool: flow.api,
      store: s3().store,
      privateBucket,
      publicationBucket,
      options: {
        resolveSecrets,
        purge: (paths) => {
          purged.push(paths);
          return Promise.resolve();
        },
      },
      telemetry: flow.servers.telemetry,
    });
    await expect(reconcile()).resolves.toStrictEqual({ completed: 1, pending: 0 });
    expect(purged).toStrictEqual([[`/v1/public/publications/${report.slug}`]]);
    const withdrawn = await flow.servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(flow.orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(stateOf(withdrawn, report.slug).publication.phase).toBe('withdrawn');
  });

  test('keeps a failed promotion pending and skips an overlapping pass', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const admitted = await flow.admitOnly.publicApi.inject({
      method: 'POST',
      url: reportUrl(flow.orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(admitted.statusCode).toBe(200);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // No secret resolver: promotion cannot run, so the row must stay pending.
      const reconcile = createPublicationReconciler({
        operator: flow.operator,
        apiPool: flow.api,
        store: s3().store,
        privateBucket,
        publicationBucket,
        options: { purge: () => Promise.resolve() },
      });
      await expect(Promise.all([reconcile(), reconcile()])).resolves.toStrictEqual([
        { completed: 0, pending: 1 },
        { completed: 0, pending: 0 },
      ]);
      expect(logged.mock.calls.map(([line]) => parseJson(String(line)))).toStrictEqual([
        {
          event: 'publication_reconciliation_pending',
          organization_id: flow.orgA,
          evaluation_id: evaluationId,
          execution_id: report.executionId,
          request_id: report.approval.request_id,
          code: 'PUBLICATION_RETRY_PENDING',
          action: 'retry_publication_without_rerunning_evaluation',
        },
      ]);
      // The guard resets after a pass, so the next pass retries the row.
      await expect(reconcile()).resolves.toStrictEqual({ completed: 0, pending: 1 });
      const pending = await flow.servers.publicApi.inject({
        method: 'GET',
        url: reportUrl(flow.orgA, 'publication'),
        headers: { authorization: 'Bearer malm_test-a' },
      });
      expect(stateOf(pending, report.slug).publication.phase).toBe('pending');
    } finally {
      logged.mockRestore();
      // Leave no admitted row for a later reconciler pass to pick up.
      await flow.admin.execute(
        sql`DELETE FROM malm.publications WHERE org_id=${flow.orgA} AND subject_kind='execution' AND subject_id=${report.executionId}`,
      );
    }
  });
});
