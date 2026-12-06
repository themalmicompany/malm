import { z } from 'zod';
import { executionSchema } from '../execution.schema.ts';
import { resourceIdSchema, parseJson } from '@malm/contracts';
import { evaluationListQuerySchema } from '../evaluation.schema.ts';

export const executionCursorSchema = z
  .object({ created_at: z.iso.datetime({ precision: 3 }), id: resourceIdSchema })
  .strict();
export const executionListQuerySchema = evaluationListQuerySchema
  .extend({ evaluation_id: resourceIdSchema.optional() })
  .superRefine((value, context) => {
    if (!value.cursor) {
      return;
    }
    try {
      const bytes = Buffer.from(value.cursor, 'base64url');
      if (bytes.toString('base64url') !== value.cursor) {
        throw new Error('Invalid encoding');
      }
      executionCursorSchema.parse(parseJson(bytes.toString('utf8')));
    } catch {
      context.addIssue({ code: 'custom', path: ['cursor'], message: 'Invalid execution cursor.' });
    }
  });
export const executionListItemSchema = z
  .object(executionSchema.shape)
  .pick({
    id: true,
    org_id: true,
    evaluation_id: true,
    status: true,
    cancel_requested_at: true,
    created_at: true,
    updated_at: true,
  })
  .extend({ created_at: executionCursorSchema.shape.created_at })
  .strict();
export const executionListSchema = z
  .object({
    items: z.array(executionListItemSchema).max(100),
    next_cursor: evaluationListQuerySchema.shape.cursor.unwrap().nullable(),
  })
  .strict();
