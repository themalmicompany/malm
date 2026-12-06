import { z } from 'zod';
import { controllerFailureCauseSchema, controllerScopeSchema } from '@malm/eval-contracts';

/** A thrown error's stable code, when it owns one that can be persisted. */
export const controllerErrorCodeSchema = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/u),
});

/** Any thrown object, kept by reference so the recorder can remember it. */
export const controllerErrorObjectSchema = z.instanceof(Object);

/** A thrown value that carries an explanation, without treating it as an Error. */
export const controllerErrorMessageSchema = z.string().min(1);

/** One private fact per attempt: what ended its launch before any task could start. */
export const controllerLaunchFailureSchema = z
  .object({
    protocol: z.literal('controller_launch_failure_v1'),
    scope: controllerScopeSchema,
    cause: controllerFailureCauseSchema,
    observed_at: z.iso.datetime(),
  })
  .strict();
