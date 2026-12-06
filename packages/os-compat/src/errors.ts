import { commandFailureSchema, systemErrorSchema } from './errors.schema.ts';

/** The Node system error code (ENOENT, EEXIST, ...) of a caught value, if it has one. */
export const errorCode = (error: unknown): string | undefined =>
  systemErrorSchema.safeParse(error).data?.code;

/** The exit status of a failed child process, if the caught value has one. */
export const exitCode = (error: unknown): number | undefined =>
  commandFailureSchema.safeParse(error).data?.code;
