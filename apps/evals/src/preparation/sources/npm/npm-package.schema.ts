import { z } from 'zod';

export const packResultSchema = z.tuple([
  z.object({ filename: z.string().regex(/^[A-Za-z0-9_.-]+\.tgz$/u) }),
]);
