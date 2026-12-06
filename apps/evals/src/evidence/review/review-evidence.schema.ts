import { z } from 'zod';

export const reviewEvidenceInputSchema = z
  .object({
    runDirectory: z.string(),
    snapshotDirectory: z.string(),
    trialId: z.string(),
    secrets: z.array(z.string()),
    taskExecutionId: z.uuid().optional(),
  })
  .strict();

export type ReviewEvidenceInput = z.infer<typeof reviewEvidenceInputSchema>;
