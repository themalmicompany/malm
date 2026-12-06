import { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { workerPreparationStartedStopSchema } from '../stop.schema.ts';

const fields = workerPreparationStartedStopSchema.shape;
export const workerPreparationClosureSchema = z
  .object({
    preparation: fields.preparation,
    candidate: fields.candidate,
    pinned_preparation: fields.pinned_preparation,
    launch: fields.launch,
    resource: fields.resource,
    operations: fields.operations,
    node_stop: fields.node_stop,
    supervisor: fields.supervisor,
    observed_container_ids: fields.observed_container_ids,
    observed_at: fields.observed_at,
  })
  .strict()
  .superRefine((value, context) => {
    if (canonicalJson(toJsonValue(value)).bytes.byteLength > 262144) {
      context.addIssue({
        code: 'custom',
        message: 'Preparation closure metadata exceeds its bound.',
      });
    }
  });
