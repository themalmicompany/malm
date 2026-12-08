import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import {
  containerIdentitySchema,
  containerImageIdSchema,
  sha256Schema,
} from '@malm/eval-contracts';

export const reviewerNameSchema = z
  .string()
  .regex(/^malm-reviewer-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u);
export const reviewerLaunchIntentSchema = z
  .object({
    schema_version: z.literal(1),
    execution_id: resourceIdSchema,
    name: reviewerNameSchema,
    image_id: containerImageIdSchema,
  })
  .strict();
export const reviewerCreatedSchema = z
  .object({ intent_sha256: sha256Schema, container_id: containerIdentitySchema })
  .strict();
export const reviewerStartSchema = z
  .object({ created_sha256: sha256Schema, container_id: containerIdentitySchema })
  .strict();
export const reviewerStartedSchema = z
  .object({ start_sha256: sha256Schema, container_id: containerIdentitySchema })
  .strict();
/**
 * settled.json records the same fields as created.json.
 * @alias
 */
export const reviewerSettledSchema = reviewerCreatedSchema;
export const reviewerExistsSchema = z.object({ Id: containerIdentitySchema });
