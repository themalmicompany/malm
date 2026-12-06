import { z } from 'zod';

// Facts reported by Harbor, not a second definition of Malm trial records.
const fields = { harbor_trial_id: z.uuid(), timestamp: z.iso.datetime() };
export const trialStartedSchema = z
  .object({
    ...fields,
    event: z.literal('trial_started'),
    trial_id: z.string().regex(/^scenario-\d+-coding-agent-\d+-repeat-\d+$/u),
    attempt: z.number().int().positive(),
    scenario_id: z.string().min(1),
    coding_agent_index: z.number().int().nonnegative(),
    harbor_directory: z.string().min(1),
  })
  .strict();
export const trialCancelledSchema = z
  .object({ ...fields, event: z.literal('trial_cancelled') })
  .strict();
export const trialFinishedSchema = z
  .object({
    ...fields,
    event: z.literal('trial_finished'),
    execution_failed: z.boolean(),
    observed_coding_agent_version: z.string().min(1).optional(),
  })
  .strict();

export const harborLifecycleEventSchema = z.discriminatedUnion('event', [
  trialStartedSchema,
  trialCancelledSchema,
  trialFinishedSchema,
]);
