import { z } from 'zod';

/** Bucket and key identifying a stored object. */
export const objectReferenceSchema = z.object({
  bucket: z.string().min(1),
  key: z.string().min(1),
});
/**
 * Object reference with its verified byte length and SHA-256; reads and writes
 * must match both.
 */
export const verifiedObjectSchema = objectReferenceSchema.extend({
  bytes: z
    .number()
    .int()
    .nonnegative()
    .max(5 * 1024 ** 3),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
/** Stable object-store failure codes carried by `ObjectStoreError`. */
export const objectStoreErrorCodeSchema = z.enum([
  'object_conflict',
  'object_size_mismatch',
  'object_hash_mismatch',
  'object_not_found',
  'object_store_unavailable',
  'object_store_timeout',
  'object_store_cancelled',
  'object_metadata_too_large',
  'object_metadata_corrupt',
]);
/** Byte chunk from a Node or object-storage stream, parsed before hashing or buffering. */
export const objectChunkSchema = z.instanceof(Uint8Array);
