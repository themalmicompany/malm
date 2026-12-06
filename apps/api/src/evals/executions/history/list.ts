import { evaluations } from '../../database/tables/evaluations.ts';
import { and, eq, sql } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import type { z } from 'zod';
import { parseJson, ApiError } from '@malm/contracts';
import { executionListItemSchema, executionCursorSchema } from '@malm/eval-contracts';
import type { executionListQuerySchema } from '@malm/eval-contracts';

export const listExecutions = async (
  client: Transaction,
  org: string,
  evaluation: string | undefined,
  query: z.infer<typeof executionListQuerySchema>,
) => {
  if (
    evaluation &&
    !(
      await client
        .select({ exists: sql`1` })
        .from(evaluations)
        .where(and(eq(evaluations.org_id, org), eq(evaluations.id, evaluation)))
    ).length
  ) {
    throw new ApiError(404, 'NOT_FOUND', 'Evaluation not found.');
  }
  const cursor = query.cursor
    ? executionCursorSchema.parse(
        parseJson(Buffer.from(query.cursor, 'base64url').toString('utf8')),
      )
    : null;
  const result = await client.execute(sql`SELECT id,org_id,evaluation_id,status,
      to_char(cancel_requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS cancel_requested_at,
      to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
      to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
     FROM malm.executions
     WHERE org_id=${org}${evaluation ? sql` AND evaluation_id=${evaluation}` : sql``}
       AND (${cursor?.created_at ?? null}::timestamptz IS NULL OR (created_at,id)<(${cursor?.created_at ?? null}::timestamptz,${cursor?.id ?? null}::uuid))
     ORDER BY created_at DESC,id DESC LIMIT ${query.limit + 1}`);
  const items = result.rows.slice(0, query.limit).map((row) => executionListItemSchema.parse(row));
  const last = items.at(-1);
  return {
    items,
    next_cursor:
      result.rows.length > query.limit && last
        ? Buffer.from(JSON.stringify({ created_at: last.created_at, id: last.id })).toString(
            'base64url',
          )
        : null,
  };
};
