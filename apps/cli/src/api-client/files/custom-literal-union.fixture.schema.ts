import { z } from 'zod';

/**
 * Two literal branches that share one custom message. Numeric literals keep the
 * plain union deliberate: `mergedLiteral` must report a single mismatch and
 * keep the shared custom message.
 */
export const customLiteralUnionSchema = z.union([
  z.literal(1, { error: 'Choose a supported number.' }),
  z.literal(2, { error: 'Choose a supported number.' }),
]);
