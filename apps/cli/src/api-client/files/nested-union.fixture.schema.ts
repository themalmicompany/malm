import { z } from 'zod';

/** Two nested plain unions, with the closest branch one level down. */
export const nestedUnionSchema = z.union([
  z.union([
    z.object({ a: z.literal('x'), b: z.string() }).strict(),
    z.object({ a: z.literal('y') }).strict(),
  ]),
  z.union([z.string(), z.object({ c: z.union([z.literal(1), z.literal(2)]) }).strict()]),
]);
