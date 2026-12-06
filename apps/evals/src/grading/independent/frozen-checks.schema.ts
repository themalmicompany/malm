import { z } from 'zod';
import { checkResultsSchema } from '@malm/eval-contracts';

export const frozenChecksSchema = z
  .object({
    version: z.literal(1),
    task_execution_id: z.uuid(),
    task_outcome: z.enum(['completed', 'failed', 'cancelled']),
    evidence_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    checks: checkResultsSchema,
    limitations: z.array(z.string()),
  })
  .strict();
