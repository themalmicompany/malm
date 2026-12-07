import { z } from 'zod';

export const codedErrorSchema = z.object({ code: z.string() });
