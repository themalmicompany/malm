import { z } from 'zod';

// One scenario × agent × repetition. trial_id is unique only within its execution_id.
// Execution is recorded here; grading is stored separately as grade revisions.

export const trialRecordSchema = z
  .object({
    trial_id: z.string().regex(/^scenario-\d+-coding-agent-\d+-repeat-\d+$/u),
    execution_id: z.string().min(1),
    attempt: z.number().int().positive().default(1),
    scenario_id: z.string().min(1),
    coding_agent_index: z.number().int().nonnegative(),
    repetition: z.number().int().positive(),
    status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'not_started']),
    started_at: z.iso.datetime().optional(),
    finished_at: z.iso.datetime().optional(),
    reason: z.string().min(1).optional(),
    harbor_trial_id: z.uuid().optional(),
    harbor_directory: z.string().min(1).optional(),
    observed_coding_agent_version: z.string().min(1).optional(),
  })
  .strict();

export type TrialRecord = z.infer<typeof trialRecordSchema>;
export const trialIdentitySchema = trialRecordSchema.pick({
  trial_id: true,
  scenario_id: true,
  coding_agent_index: true,
  repetition: true,
});

export default trialRecordSchema;
