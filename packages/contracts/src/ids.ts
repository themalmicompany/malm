import { v7 } from 'uuid';

/** A new server-made id. Client idempotency keys stay UUID v4. */
export const newId = (): string => v7();
