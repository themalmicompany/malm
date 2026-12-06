import { z } from 'zod';

export const openCodeShellArgumentsSchema = z.object({ command: z.string() });
export const openCodeEnvelopeSchema = z.object({ type: z.string() });
