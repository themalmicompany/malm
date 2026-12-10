import { z } from 'zod';
import { controllerScopeSchema } from './ownership.schema.ts';

/**
 * The bounded, control-stripped cause of one terminal launch failure. The
 * controller strips control characters and applies the message cap before it
 * persists the cause, so arbitrary driver text cannot forge log lines or grow
 * durable state.
 */
export const controllerFailureCauseSchema = z
  .object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/u),
    message: z.string().min(1).max(512),
    next: z.string().min(1).max(512),
  })
  .strict();
export type ControllerFailureCause = z.infer<typeof controllerFailureCauseSchema>;

/** A released attempt whose controller never recorded why its launch failed. */
export const controllerLaunchAbandonedCause = controllerFailureCauseSchema.parse({
  code: 'CONTROLLER_LAUNCH_ABANDONED',
  message: 'The controller released this attempt without recording why its launch failed.',
  next: 'Inspect the controller diagnostic receipt for this trial, then retry the execution.',
});

/** A finished task whose capture holds no agent trace; its review fails with this cause. */
export const controllerTraceMissingCause = controllerFailureCauseSchema.parse({
  code: 'TRIAL_TRACE_MISSING',
  message: 'The task finished, but its capture holds no agent trace, so it cannot be reviewed.',
  next: "Inspect this trial's trial.log for why the agent trace was not written, then rerun the trial.",
});

/**
 * A trial that started and then ended failed. The task handoff retains why the
 * task step raised, so a captured failure never loses its cause.
 */
export const controllerTrialExecutionFailureSchema = z
  .object({
    protocol: z.literal('trial_execution_failed_v1'),
    scope: controllerScopeSchema,
    cause: controllerFailureCauseSchema,
  })
  .strict();
export const controllerTrialFailureSchema = controllerFailureCauseSchema
  .extend({
    trial_id: controllerScopeSchema.shape.trial_id,
    attempt: controllerScopeSchema.shape.attempt,
  })
  .strict();
