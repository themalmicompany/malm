import { z } from 'zod';
import { trialRetentionStateSchema } from '@malm/eval-contracts';

export const controllerAnalysisWaitingSchema = z
  .object({
    oldest_waiting_seconds: z.coerce.number().int().nonnegative(),
  })
  .strict();

export const controllerCountsSchema = z
  .object({
    status: z.enum([
      'queued',
      'preparing',
      'running',
      'finalizing',
      'completed',
      'failed',
      'stopping',
      'cancelled',
      'unknown',
    ]),
    retention_state: trialRetentionStateSchema,
    count: z.coerce.number().int().nonnegative(),
    unobserved_running: z.coerce.number().int().nonnegative(),
  })
  .strict();
