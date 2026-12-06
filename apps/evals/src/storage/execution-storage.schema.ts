import { z } from 'zod';

export const preallocatedDirectorySchema = z
  .object({ dev: z.bigint().nonnegative(), ino: z.bigint().positive() })
  .strict();

export const directoryCreationSchema = z.union([
  z.object({ status: z.literal('fulfilled') }),
  z.object({ status: z.literal('rejected'), reason: z.instanceof(Error) }),
]);
export type DirectoryCreation = z.infer<typeof directoryCreationSchema>;

export const executionLockOwnerSchema = z
  .object({
    version: z.literal(1),
    pid: z.number().int().positive(),
    owner_id: z.uuid(),
    created_at: z.iso.datetime(),
  })
  .strict();
