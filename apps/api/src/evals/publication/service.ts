import { and, desc, DrizzleQueryError, eq, lt, sql } from 'drizzle-orm';
import {
  controllerExecutionResultHeadSchema,
  publicationListSchema,
  publicationResourceSchema,
  publicationStateSchema,
  type publishDefinitionSchema,
  type publishReportSchema,
} from '@malm/eval-contracts';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import { definitionSourceSchema, uniqueViolationSchema } from './publication.schema.ts';
import { v7 as randomUUID } from 'uuid';
import type { z } from 'zod';

import type { Actor, Organization } from '@malm/contracts';
import type { Transaction } from '../../database/connection.ts';
import { evaluations } from '../database/tables/evaluations.ts';
import { publications } from '../database/tables/publications.ts';

const readExecutionResultHead = async (
  client: Transaction,
  orgId: string,
  evaluationId: string,
  executionId: string,
) => {
  const result = await client.execute(
    sql`SELECT s.result_head FROM malm.executions e JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.org_id=${orgId}::uuid AND e.evaluation_id=${evaluationId}::uuid AND e.id=${executionId}::uuid`,
  );
  if (!result.rows.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Execution not found.');
  }
  const parsed = controllerExecutionResultHeadSchema.safeParse(result.rows[0]?.['result_head']);
  if (!parsed.success) {
    throw new ApiError(
      409,
      'TRIAL_CHECKPOINT_UNAVAILABLE',
      'Verified execution evidence is unavailable.',
    );
  }
  const head = parsed.data;
  const prefix = `orgs/${orgId}/evaluations/${evaluationId}/executions/${executionId}`;
  if (head.execution_id !== executionId || !head.checkpoint.key.startsWith(`${prefix}/`)) {
    throw new ApiError(
      409,
      'TRIAL_CHECKPOINT_UNAVAILABLE',
      'Verified execution evidence is unavailable.',
    );
  }
  return { head, ref: head.checkpoint };
};

const subject = (definition: boolean, id: string) => ({
  subject_kind: definition ? ('evaluation' as const) : ('execution' as const),
  subject_id: id,
});

const readPublication = async (
  client: Transaction,
  orgId: string,
  definition: boolean,
  id: string,
  lock = false,
) =>
  (
    await (lock
      ? client
          .select()
          .from(publications)
          .where(
            and(
              eq(publications.org_id, orgId),
              eq(publications.subject_kind, definition ? 'evaluation' : 'execution'),
              eq(publications.subject_id, id),
            ),
          )
          .for('update')
      : client
          .select()
          .from(publications)
          .where(
            and(
              eq(publications.org_id, orgId),
              eq(publications.subject_kind, definition ? 'evaluation' : 'execution'),
              eq(publications.subject_id, id),
            ),
          ))
  )[0];

const notFound = () => new ApiError(404, 'NOT_FOUND', 'Publication resource not found.');

export const finishWithdrawal = async (
  client: Transaction,
  org: Organization,
  context: { publicationId: string; requestId: string },
) => {
  const { publicationId, requestId } = context;
  const row = (
    await client
      .select()
      .from(publications)
      .where(and(eq(publications.org_id, org.id), eq(publications.id, publicationId)))
      .for('update')
  )[0];
  if (!row || row.state.request_id !== requestId || row.state.phase !== 'purge_pending') {
    return;
  }
  await client
    .update(publications)
    .set({ state: { ...row.state, phase: 'withdrawn' }, withdrawn_at: new Date() })
    .where(eq(publications.id, row.id));
};

export const admitPublication = async (
  client: Transaction,
  org: Organization,
  actor: Actor,
  context: {
    definition: boolean;
    p: { id: string; evaluationId: string };
    approval: z.infer<typeof publishDefinitionSchema> | z.infer<typeof publishReportSchema>;
    traceparent?: string;
  },
) => {
  const { definition, p, approval } = context;
  const row = await readPublication(client, org.id, definition, p.id, true);
  if (row?.slug && row.slug !== approval.public_slug) {
    throw new ApiError(
      409,
      'PUBLICATION_SLUG_IMMUTABLE',
      'The existing share slug must be retained.',
    );
  }
  if (row?.state.request_id === approval.request_id) {
    if (
      !row.state.approval ||
      canonicalJson(toJsonValue(row.state.approval)).hash !==
        canonicalJson(toJsonValue(approval)).hash
    ) {
      throw new ApiError(
        409,
        'PUBLICATION_APPROVAL_CONFLICT',
        'Publication request has changed or was withdrawn.',
      );
    }
    return row.state;
  }
  if ((row?.state.request_id ?? null) !== approval.expected_publication_request_id) {
    throw new ApiError(
      409,
      'PUBLICATION_SUPERSEDED',
      'Read the current publication before approving another revision.',
    );
  }

  let source = null;
  if ('revision' in approval) {
    const current = definitionSourceSchema.parse(
      (
        await client
          .select({ config: evaluations.config, revision: evaluations.revision })
          .from(evaluations)
          .where(and(eq(evaluations.org_id, org.id), eq(evaluations.id, p.id)))
      )[0],
    );
    if (
      current.revision !== approval.revision ||
      canonicalJson(current.config).hash !== approval.source_sha256
    ) {
      throw new ApiError(409, 'EVALUATION_REVISION_CONFLICT', 'Evaluation revision has changed.');
    }
  } else {
    const current = await readExecutionResultHead(client, org.id, p.evaluationId, p.id);
    if (current.head.manifest_sha256 !== approval.source_sha256) {
      throw new ApiError(409, 'EVALUATION_REVISION_CONFLICT', 'Execution evidence has changed.');
    }
    source = current.ref;
  }

  const state = publicationStateSchema.parse({
    request_id: approval.request_id,
    phase: 'pending',
    ...(context.traceparent ? { traceparent: context.traceparent } : {}),
    approval,
    approved: row?.state.approved ?? null,
    source,
    published_by: actor,
    requested_at: new Date().toISOString(),
    published_at: row?.state.published_at ?? null,
  });
  if (row) {
    await client
      .update(publications)
      .set({
        state,
        withdrawn_at: null,
        published_by_kind: actor.kind,
        published_by_id: actor.id,
      })
      .where(eq(publications.id, row.id));
  } else {
    const target = subject(definition, p.id);
    try {
      await client.insert(publications).values({
        org_id: org.id,
        ...target,
        visibility: 'private',
        slug: approval.public_slug,
        state,
        published_by_kind: actor.kind,
        published_by_id: actor.id,
      });
    } catch (error) {
      // Drizzle wraps the driver error; the Postgres code lives on its cause.
      const databaseError = error instanceof DrizzleQueryError ? error.cause : error;
      if (uniqueViolationSchema.safeParse(databaseError).success) {
        throw new ApiError(
          409,
          'PUBLICATION_SLUG_IMMUTABLE',
          'That publication slug is already in use.',
        );
      }
      throw error;
    }
  }
  return state;
};

type PublicationRow = typeof publications.$inferSelect;

const publicationResource = (row: PublicationRow) =>
  publicationResourceSchema.parse({
    id: row.id,
    org_id: row.org_id,
    subject_kind: row.subject_kind,
    subject_id: row.subject_id,
    visibility: row.visibility,
    slug: row.slug,
    state: row.state,
    published_by: { kind: row.published_by_kind, id: row.published_by_id },
    published_at: row.published_at?.toISOString() ?? null,
    withdrawn_at: row.withdrawn_at?.toISOString() ?? null,
  });

/** The organization's publications, newest first: `{ items, next_cursor }`. */
export const listPublications = async (
  client: Transaction,
  org: Organization,
  query: { limit: number; cursor?: string },
) => {
  const rows = await client
    .select()
    .from(publications)
    .where(
      query.cursor
        ? and(eq(publications.org_id, org.id), lt(publications.id, query.cursor))
        : eq(publications.org_id, org.id),
    )
    .orderBy(desc(publications.id))
    .limit(query.limit + 1);
  const page = rows.slice(0, query.limit);
  return publicationListSchema.parse({
    items: page.map(publicationResource),
    next_cursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
  });
};

export const readPublicationById = async (
  client: Transaction,
  org: Organization,
  publicationId: string,
) => {
  const row = (
    await client
      .select()
      .from(publications)
      .where(and(eq(publications.org_id, org.id), eq(publications.id, publicationId)))
  )[0];
  if (!row) {
    throw notFound();
  }
  return publicationResource(row);
};

export const readPublicationRowById = async (
  client: Transaction,
  org: Organization,
  publicationId: string,
) => {
  const row = (
    await client
      .select()
      .from(publications)
      .where(and(eq(publications.org_id, org.id), eq(publications.id, publicationId)))
      .for('update')
  )[0];
  if (!row) {
    throw notFound();
  }
  return row;
};

/** Withdraw one publication row; the caller resolves the public purge path from its slug. */
export const withdrawPublicationById = async (
  client: Transaction,
  org: Organization,
  actor: Actor,
  publicationId: string,
  traceparent?: string,
) => {
  const row = await readPublicationRowById(client, org, publicationId);
  if (row.state.phase === 'withdrawn') {
    return publicationResource(row);
  }
  const state = publicationStateSchema.parse({
    ...row.state,
    request_id: randomUUID(),
    phase: 'purge_pending',
    ...(traceparent ? { traceparent } : {}),
    approval: null,
    approved: row.state.approved,
    source: null,
    published_by: actor,
    requested_at: new Date().toISOString(),
    published_at: row.state.published_at,
  });
  await client
    .update(publications)
    .set({ visibility: 'private', state, withdrawn_at: new Date() })
    .where(eq(publications.id, row.id));
  return publicationResource({ ...row, visibility: 'private', state, withdrawn_at: new Date() });
};
