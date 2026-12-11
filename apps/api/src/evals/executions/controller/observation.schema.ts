import { z } from 'zod';
import {
  controllerScopeSchema,
  linearObservationErrorCodeSchema,
  linearObservationGenerationSchema,
  linearObservationPhaseSchema,
} from '@malm/eval-contracts';

/** The child writes only a stable error code to stderr. */
export const linearObservationChildFailureSchema = z
  .object({ error: linearObservationErrorCodeSchema })
  .strict();

/** The non-secret exit diagnostic fact, with child stderr redacted. */
export const linearObservationExitSchema = z
  .object({
    scope: controllerScopeSchema,
    identity: z.uuid(),
    code: z.number().nullable(),
    stderr: z.string().max(64 * 1024),
  })
  .strict();

/**
 * A shutdown abort after the request was written is not a lost read. The marker
 * lets the next start reuse the same generation; a child exit proves the read
 * was attempted and the generation is consumed normally.
 */
export const linearObservationAbortedSchema = z
  .object({
    protocol: z.literal('linear_mtest_observation_aborted_v1'),
    phase: linearObservationPhaseSchema,
    generation: linearObservationGenerationSchema,
    scope: controllerScopeSchema,
    identity: z.uuid(),
  })
  .strict();

/** A Linear read token is one 20 to 200 character run without whitespace. */
export const observerTokenSchema = z.string().min(20).max(200).regex(/^\S+$/u);
