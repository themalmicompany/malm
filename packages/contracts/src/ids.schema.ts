import { z } from 'zod';

/**
 * Server-made ids are UUID v7. They are time-ordered, so a primary-key index
 * stays compact, and they carry no prefix.
 */
export const uuidSchema = z.uuidv7();
