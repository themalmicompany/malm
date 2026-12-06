import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import {
  publicationCreateSchema,
  publicationListQuerySchema,
  publicationResourceParamsSchema,
  type checkpointReferenceSchema,
} from '@malm/eval-contracts';
import { readExecutionEvaluationId } from '../executions/records.ts';
import { promotePublication } from './promote.ts';
import {
  admitPublication,
  finishWithdrawal,
  listPublications,
  readPublicationById,
  readPublicationRowById,
  withdrawPublicationById,
} from './service.ts';
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import type { createObjectStore } from '@malm/object-storage';
import type { evaluationRoutes } from '../definitions/routes.ts';
import { orgParamsSchema } from '../../request-handling/request.schema.ts';

export const publicationRoutes = (
  api: FastifyInstance,
  withTenant: Parameters<typeof evaluationRoutes>[1],
  store: ReturnType<typeof createObjectStore>,
  privateBucket: string,
  publicationBucket: string,
  options: {
    traceparent?: (request: Parameters<typeof withTenant>[0]) => string | undefined;
    resolveSecrets?: (
      orgId: string,
      evaluationId: string,
      executionId?: string,
      source?: z.infer<typeof checkpointReferenceSchema> | null,
    ) => Promise<string[]>;
    purge: (paths: string[]) => Promise<void>;
  },
) => {
  if (privateBucket === publicationBucket) {
    throw new Error('Publication storage must use a separate private bucket.');
  }
  const root = '/v1/orgs/:orgId/publications';
  api.get(root, { config: { access: 'organization' } }, (request) => {
    const query = publicationListQuerySchema.parse(request.query);
    return withTenant(request, (client, org) =>
      listPublications(client, org, {
        limit: query.limit,
        ...(query.cursor ? { cursor: query.cursor } : {}),
      }),
    );
  });
  // No bodyLimit override: Fastify's 1 MiB default is the public JSON transport limit
  // for this request. The stored publication manifest is a separate artifact with its
  // own 1 MiB cap in `copyPublication` (`putJson(..., 1024 ** 2)`); admission under the
  // transport limit does not guarantee promotion.
  api.post(root, { config: { access: 'organization_admin' } }, async (request) => {
    const input = publicationCreateSchema.parse(request.body);
    const { subject_kind: subjectKind, subject_id: subjectId, ...approval } = input;
    const definition = subjectKind === 'evaluation';
    const files = 'files' in approval ? approval.files : [];
    if (
      canonicalJson(toJsonValue({ projection: approval.projection, files })).hash !==
      approval.approved_content_sha256
    ) {
      throw new ApiError(
        409,
        'PUBLICATION_APPROVAL_MISMATCH',
        'Approve the exact projection and file inventory.',
      );
    }
    const traceparent = options.traceparent?.(request);
    const orgId = orgParamsSchema.parse(request.params).orgId;
    const admitted = await withTenant(request, async (client, org, actor) => {
      const evaluationId = definition
        ? subjectId
        : await readExecutionEvaluationId(client, org.id, subjectId);
      const pending = await admitPublication(client, org, actor, {
        definition,
        p: { id: subjectId, evaluationId },
        approval,
        ...(traceparent ? { traceparent } : {}),
      });
      return { evaluationId, pending };
    });
    const resolveSecrets = options.resolveSecrets;
    if (!resolveSecrets) {
      return {
        request_id: admitted.pending.request_id,
        phase: admitted.pending.phase,
      };
    }
    return promotePublication({
      store,
      privateBucket,
      publicationBucket,
      orgId,
      evaluationId: admitted.evaluationId,
      ...(definition ? {} : { executionId: subjectId }),
      pending: admitted.pending,
      secrets: () =>
        resolveSecrets(
          orgId,
          admitted.evaluationId,
          definition ? undefined : subjectId,
          admitted.pending.source,
        ),
      tenant: (work) => withTenant(request, work),
    });
  });
  api.get(`${root}/:publicationId`, { config: { access: 'organization' } }, (request) => {
    const params = publicationResourceParamsSchema.parse(request.params);
    return withTenant(request, (client, org) =>
      readPublicationById(client, org, params.publicationId),
    );
  });
  api.delete(
    `${root}/:publicationId`,
    { config: { access: 'organization_admin' } },
    async (request) => {
      const params = publicationResourceParamsSchema.parse(request.params);
      const traceparent = options.traceparent?.(request);
      const { slug, state } = await withTenant(request, async (client, org, actor) => {
        const row = await readPublicationRowById(client, org, params.publicationId);
        const resource = await withdrawPublicationById(
          client,
          org,
          actor,
          params.publicationId,
          traceparent,
        );
        return { slug: row.slug, state: resource.state };
      });
      try {
        await options.purge([`/v1/public/publications/${slug}`]);
        await withTenant(request, (client, org) =>
          finishWithdrawal(client, org, {
            publicationId: params.publicationId,
            requestId: state.request_id,
          }),
        );
        return { request_id: state.request_id, phase: 'withdrawn' };
      } catch {
        return { request_id: state.request_id, phase: 'purge_pending' };
      }
    },
  );
};
