import { z } from 'zod';

/** The one create field the request hook inspects before the plugin parses the body. */
export const apiKeyCreateBodySchema = z.object({ prefix: z.unknown().optional() });
