import { z } from 'zod';

/** Host-owned handoff after Harbor archives the task, before feedback starts. */
export const taskEvidenceHandoffSchema = z
  .object({
    version: z.literal(1),
    execution_id: z.string().min(1),
    trial_id: z.string().min(1),
    task_execution_id: z.uuid(),
    task_finished_at: z.iso.datetime(),
    outcome: z.enum(['completed', 'failed', 'cancelled']),
    capture_gaps: z.array(z.string().min(1)),
    step_result: z.record(z.string(), z.json()),
  })
  .strict();
