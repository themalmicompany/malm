import { z } from 'zod';
import { modelErrorCodeSchema } from '../platform/model-error.schema.ts';
import { objectStoreErrorCodeSchema } from '../storage/object-store.ts';

/** Dependency operations traced and counted by service telemetry. */
export const dependencyOperationSchema = z.enum([
  'model.issue',
  'model.forward',
  'storage.read',
  'storage.put',
  'storage.json',
]);
/**
 * Error shape telemetry reads to label a failed operation with its stable code;
 * other errors count as `failed`, or `aborted` for an `AbortError`.
 */
export const dependencyErrorSchema = z.object({
  code: z.union([modelErrorCodeSchema, objectStoreErrorCodeSchema]),
});
/** Operation outcome label: completion state or the dependency error code that ended it. */
export const dependencyOutcomeSchema = z.union([
  z.enum(['completed', 'aborted', 'failed']),
  modelErrorCodeSchema,
  objectStoreErrorCodeSchema,
]);
