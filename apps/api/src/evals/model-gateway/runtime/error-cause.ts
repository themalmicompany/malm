import { codedErrorSchema } from './error-cause.schema.ts';

/** Class name and string error code only: messages and stacks can carry keys or row values. */
export const safeErrorCause = (error: unknown) => {
  const coded = codedErrorSchema.safeParse(error);
  return {
    error_class: error instanceof Error ? error.constructor.name : 'unknown',
    ...(coded.success ? { error_code: coded.data.code } : {}),
  };
};
