import { z } from 'zod';

export const enoentErrorSchema = z.object({ code: z.literal('ENOENT') });
export const jsonValueSchema = z.json();
