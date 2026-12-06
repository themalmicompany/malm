import type { z } from 'zod';
import type { executionGradeRequestSchema } from '../execution.schema.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';

export const savedRequestHash = (
  action: 'grade' | 'rerun' | 'render' | 'judge',
  scope: { orgId: string; evaluationId: string; executionId: string },
  request: z.infer<typeof executionGradeRequestSchema>,
) =>
  canonicalJson(
    toJsonValue({
      ...scope,
      action,
      ...request,
      trials: [...request.trials].sort((a, b) => a.trial_id.localeCompare(b.trial_id)),
    }),
  ).hash;
