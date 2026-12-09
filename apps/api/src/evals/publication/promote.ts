import { and, eq, sql } from 'drizzle-orm';
import { ApiError } from '@malm/contracts';
import type { Transaction } from '../../database/connection.ts';
import type { z } from 'zod';
import type { Organization } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import { publicationStateSchema, publicationBundleSchema } from '@malm/eval-contracts';
import { checkPublicContent, reviewedReportFiles, copyPublication } from './content.ts';
import { publications } from '../database/tables/publications.ts';

type PromotionOptions = {
  store: ObjectStore;
  privateBucket: string;
  publicationBucket: string;
  orgId: string;
  evaluationId: string;
  executionId?: string;
  pending: z.infer<typeof publicationStateSchema>;
  secrets: () => Promise<string[]>;
  tenant: <T>(work: (client: Transaction, org: Organization) => Promise<T>) => Promise<T>;
};

// Only a report approval with a captured source has reviewed files to copy.
const approvedFiles = async (
  options: PromotionOptions,
  approval: NonNullable<PromotionOptions['pending']['approval']>,
  secrets: string[],
) => {
  const { store, orgId, evaluationId, executionId, pending } = options;
  return 'files' in approval && pending.source
    ? await reviewedReportFiles(store, {
        bucket: options.privateBucket,
        prefix: `orgs/${orgId}/evaluations/${evaluationId}/executions/${executionId ?? ''}`,
        source: pending.source,
        approval,
        secrets,
      })
    : [];
};

export const promotePublication = async (options: PromotionOptions) => {
  const { pending, store, evaluationId, executionId } = options;
  if (pending.phase === 'published') {
    return { request_id: pending.request_id, phase: pending.phase };
  }
  const approval = pending.approval;
  if (pending.phase !== 'pending' || !approval) {
    throw new ApiError(409, 'PUBLICATION_SUPERSEDED', 'Publication was withdrawn or replaced.');
  }
  const definition = executionId === undefined;
  const secrets = await options.secrets();
  checkPublicContent(Buffer.from(JSON.stringify(approval.projection)), secrets);
  const bodies = await approvedFiles(options, approval, secrets);
  const bundle = publicationBundleSchema.parse({
    kind: definition ? 'definition' : 'report',
    slug: approval.public_slug,
    revision: approval.approved_content_sha256,
    projection: approval.projection,
    files: 'files' in approval ? approval.files : [],
  });
  const approved = await copyPublication(store, {
    bucket: options.publicationBucket,
    bundle,
    files: bodies,
  });
  const promoted = await options.tenant(async (client, org) => {
    const state = publicationStateSchema.parse({
      ...pending,
      phase: 'published',
      approved: { key: approved.key, bytes: approved.bytes, sha256: approved.sha256 },
      published_at: new Date().toISOString(),
    });
    const result = await client
      .update(publications)
      .set({ state, visibility: 'public', published_at: new Date(), withdrawn_at: null })
      .where(
        and(
          eq(publications.org_id, org.id),
          eq(publications.subject_kind, definition ? 'evaluation' : 'execution'),
          eq(publications.subject_id, executionId ?? evaluationId),
          sql`${publications.state}->>'request_id'=${approval.request_id} AND ${publications.state}->>'phase'='pending'`,
        ),
      )
      .returning({ id: publications.id });
    return result.length > 0;
  });
  if (!promoted) {
    throw new ApiError(409, 'PUBLICATION_SUPERSEDED', 'Publication was withdrawn or replaced.');
  }
  return { request_id: approval.request_id, phase: 'published' };
};
