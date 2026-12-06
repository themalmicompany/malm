import { z } from 'zod';

export const gradingPolicySchema = z.literal('independent-v1');
export const gradingRevisionSchema = z
  .object({
    path: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

export const independentGradingBasisSchema = z
  .object({
    task_execution_id: z.uuid().nullable(),
    task_outcome: z.enum(['completed', 'failed', 'cancelled']).nullable(),
    evidence: gradingRevisionSchema.nullable(),
    checks: gradingRevisionSchema.nullable(),
  })
  .strict();
