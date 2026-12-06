import { z } from 'zod';
import { managerScopeSchema } from './process.schema.ts';
export const recoveryScopeSchema = managerScopeSchema.extend({
  ActiveEnterTimestampMonotonic: z.string().regex(/^[0-9]+$/u),
});
export const recoveryCgroupSchema = z
  .string()
  .startsWith('/')
  .max(1024)
  .refine((value) =>
    value
      .slice(1)
      .split('/')
      .every((part) => /^[A-Za-z0-9_.@-]+$/u.test(part) && part !== '.' && part !== '..'),
  );
