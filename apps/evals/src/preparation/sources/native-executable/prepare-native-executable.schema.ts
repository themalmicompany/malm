import { z } from 'zod';

export const commandNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u);
