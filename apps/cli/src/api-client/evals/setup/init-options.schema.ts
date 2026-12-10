import { z } from 'zod';

/** The parts of the `--json` envelope the init-options flow test reads. */
export const envelopeSchema = z.looseObject({
  next: z.string().optional(),
  error: z.looseObject({ code: z.string() }).optional(),
});
export const spawnFailureSchema = z.looseObject({ code: z.number(), stdout: z.string() });
