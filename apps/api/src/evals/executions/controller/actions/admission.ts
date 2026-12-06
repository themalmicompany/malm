import type { Transaction } from '../../../../database/connection.ts';
import { ApiError, type Actor } from '@malm/contracts';
import type { executionGradeRequestSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { recordAdmittedExecution } from '../../records.ts';
import { acceptControllerAction } from '../../saved/accept.ts';
import { savedAdmissionOutcomeSchema } from '../../saved/saved.schema.ts';

/** Admit one saved grade, render or review in the caller's transaction. */
export const admitControllerSavedAction = async (
  action: 'grade' | 'render' | 'judge',
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  body: z.infer<typeof executionGradeRequestSchema>,
  hash: string,
  actor: Actor,
  traceparent?: string,
) => {
  const outcome = savedAdmissionOutcomeSchema.parse({
    outcome: await acceptControllerAction(client, {
      action,
      org,
      evaluation,
      execution,
      body,
      hash,
      actor,
      traceparent,
    }),
  }).outcome;
  if (outcome === 'retired') {
    throw new ApiError(
      409,
      'EXECUTION_REQUEST_RETIRED',
      'Read this historical request instead of replaying it.',
    );
  }
  return recordAdmittedExecution(client, org, evaluation, execution);
};
