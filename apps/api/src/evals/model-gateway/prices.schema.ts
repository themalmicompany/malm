import { z } from 'zod';
import { sha256Schema, modelProviderSchema } from '@malm/eval-contracts';
const sourceEntry = z
  .object({ litellm_provider: z.string().optional(), mode: z.string().optional() })
  .catchall(z.json());
export const catalogSchema = z.record(z.string(), sourceEntry);
export const revisionSchema = z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/u) });
export const priceSnapshotItemSchema = z.object({
  provider: modelProviderSchema,
  model: z.string().min(1),
  rates: z.record(z.string(), z.string()),
  time_dependent: z.boolean(),
  source_entry: z.object({
    source_model_key: z.string().min(1),
    off_peak_pricing: z.record(z.string(), z.json()).optional(),
  }),
  fingerprint: sha256Schema,
});
export const priceSnapshotSchema = z.object({
  revision: revisionSchema.shape.sha,
  items: z.array(priceSnapshotItemSchema).min(1),
});
export type PriceSyncMode = 'online' | 'bundled';
/** `off` keeps the bundled pinned catalog only and never contacts the price source. */
export const modelPriceSyncSchema = z
  .preprocess((value) => (value === '' ? undefined : value), z.enum(['on', 'off']).default('on'))
  .transform((value): PriceSyncMode => (value === 'off' ? 'bundled' : 'online'));
export const timePriceSchema = z.object({ off_peak_pricing: z.record(z.string(), z.unknown()) });
export const priceRowsSchema = z.array(
  z.object({
    id: z.uuid(),
    provider: modelProviderSchema,
    model: z.string(),
    rates: z.record(z.string(), z.string()),
    time_dependent: z.boolean(),
    observed_at: z.coerce.date(),
    source_revision: z.string(),
  }),
);
export const priceSyncRowsSchema = z.array(
  z.object({
    checked_at: z.coerce.date(),
    succeeded_at: z.coerce.date().nullable(),
    status: z.enum(['ok', 'failed']),
  }),
);
