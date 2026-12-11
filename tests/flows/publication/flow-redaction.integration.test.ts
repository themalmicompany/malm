import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { ApiError, apiErrorResponseSchema } from '@malm/contracts';
import { publicPublicationSchema } from '@malm/eval-contracts';
import { publicationSecretResolver } from '../../../apps/api/src/evals/publication/runtime/secrets.ts';
import { dbUrl } from '../../support/disposable-postgres.fixture.ts';
import {
  durable,
  iso,
  keyId,
  parseBody,
  privateBucket,
  promotionResponseSchema,
  traceparent,
  usePublicationFlow,
} from './flow.fixture.ts';

describe.skipIf(!dbUrl)('publication secret redaction over real PostgreSQL', () => {
  const flow = usePublicationFlow();
  const {
    s3,
    secretsByEvaluation,
    stateOf,
    seedEvaluation,
    expectedPublic,
    seedReportExecution,
    reportUrl,
  } = flow;

  test('blocks content that carries a durable secret', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const report = await seedReportExecution(evaluationId, evaluationConfig, {
      unsafeReport: true,
    });
    secretsByEvaluation.set(evaluationId, [durable]);
    try {
      const blocked = await flow.servers.publicApi.inject({
        method: 'POST',
        url: reportUrl(flow.orgA, 'publish'),
        headers: { authorization: 'Bearer malm_test-a' },
        payload: {
          subject_kind: 'execution',
          subject_id: report.executionId,
          ...report.approval,
        },
      });
      expect(blocked.statusCode).toBe(409);
      const body = parseBody(apiErrorResponseSchema, blocked);
      expect(body).toStrictEqual({
        error: {
          code: 'PUBLICATION_UNSAFE',
          message: 'Publication content must be reviewed and secret checked.',
          retryable: false,
          request_id: body.error.request_id,
          hint: 'Read the current resource and revision, then reconcile the same request before changing it.',
        },
      });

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

      // The block leaves the admitted request pending, still owned by org A.
      const pending = await flow.servers.publicApi.inject({
        method: 'GET',
        url: reportUrl(flow.orgA, 'publication'),
        headers: { authorization: 'Bearer malm_test-a' },
      });
      expect(pending.statusCode).toBe(200);
      const pendingBody = stateOf(pending, report.slug);
      expect(pendingBody).toStrictEqual({
        public_slug: report.slug,
        publication: {
          request_id: report.approval.request_id,
          phase: 'pending',
          approval: report.approval,
          approved: null,
          source: report.manifestRef,
          traceparent: pendingBody.publication.traceparent,
          published_by: { kind: 'api-key', id: keyId },
          requested_at: pendingBody.publication.requested_at,
          published_at: null,
        },
      });
      expect(pendingBody.publication.traceparent).toMatch(traceparent);
      expect(pendingBody.publication.requested_at).toMatch(iso);
    } finally {
      // Leave no admitted row for a later test or the reconciler to pick up.
      secretsByEvaluation.delete(evaluationId);
      await flow.admin.execute(
        sql`DELETE FROM malm.publications WHERE org_id=${flow.orgA} AND subject_kind='execution' AND subject_id=${report.executionId}`,
      );
    }
  });

  test('publishes an execution whose frozen connection supplies the redaction value', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const connectionId = randomUUID();
    const connectionName = `frozen-${connectionId.slice(0, 8)}`;
    const value = `connection-value-${randomUUID()}`;
    const sealed = flow.cipher.encrypt(
      JSON.stringify({ values: { value }, history: [] }),
      flow.orgA,
      connectionId,
      1,
    );
    // The publisher's operator role cannot read connection rows; the resolver
    // reads this one through the organization's API role.
    await flow.admin.execute(sql`INSERT INTO malm.connections
      (id, org_id, name, use, kind, auth, destinations, encrypted_token, key_id)
      VALUES (${connectionId}, ${flow.orgA}::uuid, ${connectionName}, 'trial', 'static',
        '{"type":"static","fields":["value"]}'::jsonb, '["https://example.invalid"]'::jsonb,
        ${sealed.encrypted_token}, ${sealed.key_id})`);
    const report = await seedReportExecution(evaluationId, evaluationConfig, {
      connection: { id: connectionId, name: connectionName, revision: 1, value },
    });

    const published = await flow.connected.publicApi.inject({
      method: 'POST',
      url: reportUrl(flow.orgA, 'publish'),
      headers: { authorization: 'Bearer malm_test-a' },
      payload: { subject_kind: 'execution', subject_id: report.executionId, ...report.approval },
    });
    expect(published.statusCode).toBe(200);
    expect(parseBody(promotionResponseSchema, published)).toStrictEqual({
      request_id: report.approval.request_id,
      phase: 'published',
    });

    const publicReport = await flow.connected.publicApi.inject({
      method: 'GET',
      url: `/v1/public/publications/${report.slug}`,
    });
    expect(publicReport.statusCode).toBe(200);
    expect(parseBody(publicPublicationSchema, publicReport)).toStrictEqual(expectedPublic(report));
  });

  test('refuses frozen connection values the publisher cannot read', async () => {
    const { evaluationId, evaluationConfig } = await seedEvaluation();
    const connectionId = randomUUID();
    const connectionName = `unreadable-${connectionId.slice(0, 8)}`;
    // The stored payload lacks the field the frozen reference names. Its history
    // still holds the fingerprinted value, so only the missing field refuses it.
    const sealed = flow.cipher.encrypt(
      JSON.stringify({ values: {}, history: ['unused-frozen-value'] }),
      flow.orgA,
      connectionId,
      1,
    );
    await flow.admin.execute(sql`INSERT INTO malm.connections
      (id, org_id, name, use, kind, auth, destinations, encrypted_token, key_id)
      VALUES (${connectionId}, ${flow.orgA}::uuid, ${connectionName}, 'trial', 'static',
        '{"type":"static","fields":["value"]}'::jsonb, '["https://example.invalid"]'::jsonb,
        ${sealed.encrypted_token}, ${sealed.key_id})`);
    const report = await seedReportExecution(evaluationId, evaluationConfig, {
      connection: {
        id: connectionId,
        name: connectionName,
        revision: 1,
        value: 'unused-frozen-value',
      },
    });
    const sources = { tenant: flow.api, store: s3().store, bucket: privateBucket };
    for (const resolve of [
      publicationSecretResolver(sources),
      publicationSecretResolver({ ...sources, connections: flow.cipher }),
    ]) {
      await expect(
        resolve({
          orgId: flow.orgA,
          evaluationId,
          executionId: report.executionId,
          source: report.manifestRef,
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ApiError && error.code === 'PUBLICATION_CONNECTIONS_UNAVAILABLE',
      );
    }
  });
});
