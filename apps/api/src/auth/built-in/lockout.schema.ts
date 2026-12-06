import { z } from 'zod';

/** The only sign-in field the lockout hook reads; other fields belong to Better Auth. */
export const signInEmailBodySchema = z.object({ email: z.string() });
