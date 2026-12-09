import { describe, expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { apiErrorResponseSchema } from '@malm/contracts';
import {
  publicPublicationSchema,
  publicationListSchema,
  publicationResourceSchema,
} from '@malm/eval-contracts';
import { inOrganization } from '../../../apps/api/src/database/client.ts';
import { dbUrl } from '../../support/disposable-postgres.fixture.ts';
import {
  iso,
  keyId,
  parseBody,
  promotionResponseSchema,
  traceparent,
  usePublicationFlow,
} from './flow.fixture.ts';

describe.skipIf(!dbUrl)('publication flow over real PostgreSQL and object storage', () => {
  const flow = usePublicationFlow();
  const {
    publicationsPath,
    stateOf,
    seedEvaluation,
    expectedPublic,
    seedReportExecution,
    definitionApproval,
    reportUrl,
    definitionUrl,
  } = flow;

  const withdrawPublication = async (orgId: string, token: string, slug: string) => {
    const id = await publicationId(orgId, token, slug);
    return flow.servers.publicApi.inject({
      method: 'DELETE',
      url: `${publicationsPath(orgId)}/${id}`,
      headers: { authorization: `Bearer ${token}` },
    });
  };
  const publicationId = async (orgId: string, token: string, slug: string) => {
    const response = await flow.servers.publicApi.inject({
      method: 'GET',
      url: `${publicationsPath(orgId)}?limit=100`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    const page = parseBody(publicationListSchema, response);
    const found = page.items.find((item) => item.slug === slug);
    if (!found) {
      throw new Error(`Publication ${slug} not found.`);
    }
    return found.id;
  };

  test('publishes a report and a definition for org A and serves both publicly', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const definition = definitionApproval(evaluationId, evaluationConfig);

    const reportResponse = await flow.servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(flow.orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(reportResponse.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, reportResponse)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'published',
    });

    const definitionResponse = await flow.servers.publicApi.inject({
      method: 'POST',
      url: definitionUrl(flow.orgA),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'evaluation', subject_id: evaluationId, ...definition.approval },
    });
    expect(definitionResponse.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, definitionResponse)).toStrictEqual({
      request_id: definition.approval.request_id,
      phase: 'published',
    });

    const publicReport = await flow.servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}`,
    });
    expect(publicReport.statusCode).toBe(200);
    expect(parseBody(publicPublicationSchema, publicReport)).toStrictEqual(expectedPublic(report));

    // The copied report is the exact reviewed byte sequence, not a re-render.
    const publicReportFile = await flow.servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}/files/report.html`,
    });
    expect(publicReportFile.statusCode).toBe(200);
    expect(publicReportFile.rawPayload).toStrictEqual(report.reportBytes);

    const publicDefinition = await flow.servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${definition.slug}`,
    });
    expect(publicDefinition.statusCode).toBe(200);
    expect(parseBody(publicPublicationSchema, publicDefinition)).toStrictEqual({
      kind: 'definition' as const,
      slug: definition.slug,
      revision: definition.approval.approved_content_sha256,
      projection: definition.projection,
      files: [],
    });

    const reportState = await flow.servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(flow.orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(reportState.statusCode).toBe(200);
    const reportBody = stateOf(reportState, report.slug);
    expect(reportBody).toStrictEqual({
      public_slug: report.slug,
      publication: {
        request_id: report.approval.request_id,
        phase: 'published',
        approval: report.approval,
        approved: report.expectedApproved,
        source: report.manifestRef,
        traceparent: reportBody.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: reportBody.publication.requested_at,
        published_at: reportBody.publication.published_at,
      },
    });
    expect(reportBody.publication.requested_at).toMatch(iso);
    expect(reportBody.publication.published_at).toMatch(iso);
    expect(reportBody.publication.traceparent).toMatch(traceparent);

    const definitionState = await flow.servers.publicApi.inject({
      method: 'GET',
      url: definitionUrl(flow.orgA),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(definitionState.statusCode).toBe(200);
    const definitionBody = stateOf(definitionState, definition.slug);
    expect(definitionBody).toStrictEqual({
      public_slug: definition.slug,
      publication: {
        request_id: definition.approval.request_id,
        phase: 'published',
        approval: definition.approval,
        approved: definition.expectedApproved,
        source: null,
        traceparent: definitionBody.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: definitionBody.publication.requested_at,
        published_at: definitionBody.publication.published_at,
      },
    });
    expect(definitionBody.publication.requested_at).toMatch(iso);
    expect(definitionBody.publication.published_at).toMatch(iso);
    expect(definitionBody.publication.traceparent).toMatch(traceparent);
  });

  test('org A reads publications by id before and after withdrawal', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const definition = definitionApproval(evaluationId, evaluationConfig);
    const publications = [
      {
        kind: 'execution',
        subject: report.executionId,
        slug: report.slug,
        url: reportUrl(flow.orgA, 'publish'),
        approval: report.approval,
        approved: report.expectedApproved,
        source: report.manifestRef,
      },
      {
        kind: 'evaluation',
        subject: evaluationId,
        slug: definition.slug,
        url: definitionUrl(flow.orgA),
        approval: definition.approval,
        approved: definition.expectedApproved,
        source: null,
      },
    ] as const;

    for (const publication of publications) {
      // Publishing is covered by the report-and-definition test; this only seeds a row.
      const created = await flow.servers.publicApi.inject({
        method: 'POST',
        url: publication.url,
        headers: { authorization: 'Bearer malm_test-a' },
        payload: {
          subject_kind: publication.kind,
          subject_id: publication.subject,
          ...publication.approval,
        },
      });
      expect(created.statusCode).toBe(200);

      const publicationIdForOrg = await publicationId(flow.orgA, 'malm_test-a', publication.slug);
      const read = await flow.servers.publicApi.inject({
        method: 'GET',
        url: `${publicationsPath(flow.orgA)}/${publicationIdForOrg}`,
        headers: { authorization: 'Bearer malm_test-a' },
      });
      expect(read.statusCode).toBe(200);
      const before = parseBody(publicationResourceSchema, read);
      expect(before).toStrictEqual({
        id: publicationIdForOrg,
        org_id: flow.orgA,
        subject_kind: publication.kind,
        subject_id: publication.subject,
        visibility: 'public',
        slug: publication.slug,
        state: {
          request_id: publication.approval.request_id,
          phase: 'published',
          traceparent: before.state.traceparent,
          approval: publication.approval,
          approved: publication.approved,
          source: publication.source,
          published_by: { kind: 'api-key', id: keyId },
          requested_at: before.state.requested_at,
          published_at: before.state.published_at,
        },
        published_by: { kind: 'api-key', id: keyId },
        published_at: before.published_at,
        withdrawn_at: null,
      });
      expect(before.state.traceparent).toMatch(traceparent);
      expect(before.state.requested_at).toMatch(iso);

      const withdrawn = await withdrawPublication(flow.orgA, 'malm_test-a', publication.slug);
      expect(withdrawn.statusCode).toBe(200);
      const withdrawal = parseBody(promotionResponseSchema, withdrawn);

      const readAfterWithdrawal = await flow.servers.publicApi.inject({
        method: 'GET',
        url: `${publicationsPath(flow.orgA)}/${publicationIdForOrg}`,
        headers: { authorization: 'Bearer malm_test-a' },
      });
      expect(readAfterWithdrawal.statusCode).toBe(200);
      const after = parseBody(publicationResourceSchema, readAfterWithdrawal);
      expect(after).toStrictEqual({
        id: publicationIdForOrg,
        org_id: flow.orgA,
        subject_kind: publication.kind,
        subject_id: publication.subject,
        visibility: 'private',
        slug: publication.slug,
        state: {
          request_id: withdrawal.request_id,
          phase: 'withdrawn',
          traceparent: after.state.traceparent,
          approval: null,
          approved: before.state.approved,
          source: null,
          published_by: { kind: 'api-key', id: keyId },
          requested_at: after.state.requested_at,
          published_at: before.state.published_at,
        },
        published_by: { kind: 'api-key', id: keyId },
        published_at: before.published_at,
        withdrawn_at: after.withdrawn_at,
      });
      expect(after.state.traceparent).toMatch(traceparent);
      expect(after.state.requested_at).toMatch(iso);
      expect(after.withdrawn_at).toMatch(iso);
    }
  });

  test('denies org B reading and withdrawing a publication owned by org A', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const published = await flow.servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(flow.orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(published.statusCode).toBe(200);

    const readDenied = await flow.servers.publicApi.inject({
      method: 'GET',
      url: publicationsPath(flow.orgA),
      headers: { authorization: 'Bearer malm_test-b' },
    });
    expect(readDenied.statusCode).toBe(404);
    const readBody = parseBody(apiErrorResponseSchema, readDenied);
    expect(readBody).toStrictEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Resource not found.',
        retryable: false,
        request_id: readBody.error.request_id,
        hint: 'Check the resource ID within the selected organization.',
      },
    });

    // Org B's token cannot address org A's path even when it names org A's IDs.
    const pathMismatch = await flow.servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(flow.orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-b' },
    });
    expect(pathMismatch.statusCode).toBe(404);
    const pathBody = parseBody(apiErrorResponseSchema, pathMismatch);
    expect(pathBody).toStrictEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Resource not found.',
        retryable: false,
        request_id: pathBody.error.request_id,
        hint: 'Check the resource ID within the selected organization.',
      },
    });

    // Org A's real publication id is not addressable under org B's path.
    const publicationIdA = await publicationId(flow.orgA, 'malm_test-a', report.slug);
    const readByIdDenied = await flow.servers.publicApi.inject({
      method: 'GET',
      url: `${publicationsPath(flow.orgB)}/${publicationIdA}`,
      headers: { authorization: 'Bearer malm_test-b' },
    });
    expect(readByIdDenied.statusCode).toBe(404);
    expect(parseBody(apiErrorResponseSchema, readByIdDenied).error.code).toBe('NOT_FOUND');

    const withdrawDenied = await flow.servers.publicApi.inject({
      method: 'DELETE',
      url: `${publicationsPath(flow.orgB)}/${publicationIdA}`,
      headers: { authorization: 'Bearer malm_test-b' },
    });
    expect(withdrawDenied.statusCode).toBe(404);
    const withdrawBody = parseBody(apiErrorResponseSchema, withdrawDenied);
    expect(withdrawBody).toStrictEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Publication resource not found.',
        retryable: false,
        request_id: withdrawBody.error.request_id,
        hint: 'Check the resource ID within the selected organization.',
      },
    });

    // Row-level security, not only the service's explicit org filter, must hide the row.
    const orgBProbe = await inOrganization(
      flow.api,
      { actor: { kind: 'api-key', id: keyId }, org_id: flow.orgB },
      async (client) => ({
        selected: (
          await client.execute(sql`SELECT id FROM malm.executions WHERE id = ${report.executionId}`)
        ).rows.length,
        updated: (
          await client.execute(
            sql`UPDATE malm.executions SET status = 'failed' WHERE id = ${report.executionId} RETURNING id`,
          )
        ).rows.length,
      }),
      true,
    );
    expect(orgBProbe).toStrictEqual({ selected: 0, updated: 0 });

    // Org A still owns a published, publicly readable report.
    const stillPublished = await flow.servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(flow.orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(stillPublished.statusCode).toBe(200);
    const stillBody = stateOf(stillPublished, report.slug);
    expect(stillBody).toStrictEqual({
      public_slug: report.slug,
      publication: {
        request_id: report.approval.request_id,
        phase: 'published',
        approval: report.approval,
        approved: report.expectedApproved,
        source: report.manifestRef,
        traceparent: stillBody.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: stillBody.publication.requested_at,
        published_at: stillBody.publication.published_at,
      },
    });
    expect(stillBody.publication.traceparent).toMatch(traceparent);
    expect(stillBody.publication.requested_at).toMatch(iso);
    expect(stillBody.publication.published_at).toMatch(iso);

    const publicReport = await flow.servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}`,
    });
    expect(publicReport.statusCode).toBe(200);
    expect(parseBody(publicPublicationSchema, publicReport)).toStrictEqual(expectedPublic(report));
  });

  test('withdraws a published report and then denies public re-reads', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig);
    const published = await flow.servers.publicApi.inject({
      method: 'POST',
      url: reportUrl(flow.orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(published.statusCode).toBe(200);
    const before = await flow.servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(flow.orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    const publishedAt = stateOf(before, report.slug).publication.published_at;
    expect(publishedAt).not.toBeNull();

    const withdrawn = await withdrawPublication(flow.orgA, 'malm_test-a', report.slug);
    expect(withdrawn.statusCode).toBe(200);
    const withdrawal = parseBody(promotionResponseSchema, withdrawn);
    // Withdrawal is its own request: a fresh v7 UUID, never the publish request's id.
    expect(withdrawal.request_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(withdrawal.request_id).not.toBe(report.approval.request_id);
    expect(withdrawal).toStrictEqual({ request_id: withdrawal.request_id, phase: 'withdrawn' });

    const publicReport = await flow.servers.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}`,
    });
    expect(publicReport.statusCode).toBe(404);
    const publicBody = parseBody(apiErrorResponseSchema, publicReport);
    expect(publicBody).toStrictEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Public report not found.',
        retryable: false,
        request_id: publicBody.error.request_id,
        hint: 'Check the resource ID within the selected organization.',
      },
    });

    const state = await flow.servers.publicApi.inject({
      method: 'GET',
      url: reportUrl(flow.orgA, 'publication'),
      headers: { authorization: 'Bearer malm_test-a' },
    });
    expect(state.statusCode).toBe(200);
    const body = stateOf(state, report.slug);
    expect(body).toStrictEqual({
      public_slug: report.slug,
      publication: {
        // The stored state carries the id the withdrawal response returned.
        request_id: withdrawal.request_id,
        phase: 'withdrawn',
        approval: null,
        approved: report.expectedApproved,
        source: null,
        traceparent: body.publication.traceparent,
        published_by: { kind: 'api-key', id: keyId },
        requested_at: body.publication.requested_at,
        published_at: publishedAt,
      },
    });
    expect(body.publication.requested_at).toMatch(iso);
    expect(body.publication.traceparent).toMatch(traceparent);
  });
});
