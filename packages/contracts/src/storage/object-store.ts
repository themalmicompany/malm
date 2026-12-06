import type { z } from 'zod';

import type { objectStoreErrorCodeSchema } from './object-store.schema.ts';
export * from './object-store.schema.ts';
/** Object-store failure carrying a stable code; callers branch on `code`, not the message. */
export class ObjectStoreError extends Error {
  constructor(readonly code: z.infer<typeof objectStoreErrorCodeSchema>) {
    super(code);
  }
}
