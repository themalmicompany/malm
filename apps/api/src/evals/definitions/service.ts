import { validateSecretPins } from '../secrets.ts';
import type { Actor, Organization } from '@malm/contracts';
import { ApiError } from '@malm/contracts';
import type { evaluationUpdateSchema, evaluationWriteSchema } from '@malm/eval-contracts';
import { and, asc, eq, gt, or, sql } from 'drizzle-orm';
import { v7 as randomUUID } from 'uuid';
import type { Transaction } from '../../database/connection.ts';
import type { z } from 'zod';
import { evaluations } from '../database/tables/evaluations.ts';
import type { cursorSchema } from './definitions.schema.ts';
import { databaseEvaluationSchema, databaseEvaluationSummarySchema } from './definitions.schema.ts';

const summaryColumns = {
  id: evaluations.id,
  org_id: evaluations.org_id,
  name: evaluations.name,
  revision: evaluations.revision,
  created_by_kind: evaluations.created_by_kind,
  created_by_id: evaluations.created_by_id,
  created_at: evaluations.created_at,
  updated_at: evaluations.updated_at,
};
const columns = { ...summaryColumns, config: evaluations.config };

export const createEval = async (
  client: Transaction,
  { org, actor }: { org: Organization; actor: Actor },
  body: z.infer<typeof evaluationWriteSchema>,
) => {
  await validateSecretPins(client, org.id, body.config);
  const id = randomUUID();
  const [row] = await client
    .insert(evaluations)
    .values({
      id,
      org_id: org.id,
      config: { ...body.config, evaluation_id: id },
      created_by_kind: actor.kind,
      created_by_id: actor.id,
    })
    .returning(columns);
  return databaseEvaluationSchema.parse(row);
};

export const listEvals = async (
  client: Transaction,
  orgId: string,
  { limit, after }: { limit: number; after: z.infer<typeof cursorSchema> | null },
) => {
  const rows = await client
    .select(summaryColumns)
    .from(evaluations)
    .where(
      and(
        eq(evaluations.org_id, orgId),
        after
          ? or(
              gt(evaluations.created_at, new Date(after.created_at)),
              and(
                eq(evaluations.created_at, new Date(after.created_at)),
                gt(evaluations.id, after.id),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(asc(evaluations.created_at), asc(evaluations.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).map((row) => databaseEvaluationSummarySchema.parse(row));
  const last = items.at(-1);
  return {
    items,
    next_cursor:
      rows.length > limit && last
        ? Buffer.from(JSON.stringify({ created_at: last.created_at, id: last.id })).toString(
            'base64url',
          )
        : null,
  };
};

export const readEval = async (client: Transaction, orgId: string, id: string) => {
  const [row] = await client
    .select(columns)
    .from(evaluations)
    .where(and(eq(evaluations.org_id, orgId), eq(evaluations.id, id)));
  if (!row) {
    throw new ApiError(404, 'NOT_FOUND', 'Evaluation not found.');
  }
  return databaseEvaluationSchema.parse(row);
};

export const updateEval = async (
  client: Transaction,
  { orgId, id }: { orgId: string; id: string },
  body: z.infer<typeof evaluationUpdateSchema>,
) => {
  if (body.config.evaluation_id !== undefined && body.config.evaluation_id !== id) {
    throw new ApiError(
      400,
      'EVALUATION_CONFIG_INVALID',
      'Configuration evaluation_id must match the resource.',
    );
  }
  await validateSecretPins(client, orgId, body.config);
  const db = client;
  const [current] = await db
    .select({ revision: evaluations.revision })
    .from(evaluations)
    .where(and(eq(evaluations.org_id, orgId), eq(evaluations.id, id)))
    .for('update');
  if (!current) {
    throw new ApiError(404, 'NOT_FOUND', 'Evaluation not found.');
  }
  const [row] = await db
    .update(evaluations)
    .set({
      config: { ...body.config, evaluation_id: id },
      revision: sql`${evaluations.revision}+1`,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(evaluations.org_id, orgId),
        eq(evaluations.id, id),
        eq(evaluations.revision, body.expected_revision),
      ),
    )
    .returning(columns);
  if (!row) {
    throw new ApiError(
      409,
      'EVALUATION_REVISION_CONFLICT',
      'Evaluation has changed. Read its current revision before updating.',
    );
  }
  return databaseEvaluationSchema.parse(row);
};
