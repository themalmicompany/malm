import type { Transaction } from '../../../../database/connection.ts';
import { ApiError, type Actor } from '@malm/contracts';
import type { executionGradeRequestSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { recordAdmittedExecution } from '../../records.ts';
import { acceptControllerAction } from '../../saved/accept.ts';
import { savedAdmissionOutcomeSchema } from '../../saved/saved.schema.ts';

/** Admit the selected rerun and allocate only its explicit new attempts. */
export const admitControllerRerun = async (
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
      action: 'rerun',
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
      'This request is historical. Read its retained evidence.',
    );
  }
  return recordAdmittedExecution(client, org, evaluation, execution);
};
