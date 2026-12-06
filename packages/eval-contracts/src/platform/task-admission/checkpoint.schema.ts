import { z } from 'zod';
import {
  workerControllerOutcomeSchema,
  workerControllerCheckpointSchema,
} from '../controller.schema.ts';
import { checkpointFileSchema } from '../checkpoint.schema.ts';
import { sha256Schema } from '../inputs.schema.ts';

export const workerTaskAdmissionOutcomeSchema = z
  .object({
    ...workerControllerOutcomeSchema.shape,
    stage: z.literal('task_admission'),
    code: z.enum(['WORKER_TASK_ADMISSION_FAILED', 'WORKER_INTERRUPTED', 'WORKER_CANCELLED']),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.status === 'cancelled') !== (value.code === 'WORKER_CANCELLED')) {
      context.addIssue({ code: 'custom', message: 'Task cancellation must match its outcome.' });
    }
  });

export const workerTaskAdmissionFailureSchema = z
  .object({ kind: z.literal('task_admission'), outcome: workerTaskAdmissionOutcomeSchema })
  .strict();

export const workerTaskAdmissionCheckpointSchema = z
  .object({
    ...workerControllerCheckpointSchema.shape,
    kind: z.literal('task_admission'),
    preparation_sha256: sha256Schema,
    task_admission: z
      .object({
        acceptance_sha256: sha256Schema,
        outcome_sha256: sha256Schema,
        task_stop_sha256: sha256Schema,
        diagnostic_sha256: sha256Schema,
      })
      .strict(),
    files: z.array(checkpointFileSchema).length(4),
  })
  .omit({ controller: true })
  .strict()
  .superRefine((value, context) => {
    const expected = new Map([
      ['controller/accept-intent.json', value.task_admission.acceptance_sha256],
      ['controller/outcome.json', value.task_admission.outcome_sha256],
      ['controller/task-stop.json', value.task_admission.task_stop_sha256],
      ['controller/diagnostic.json', value.task_admission.diagnostic_sha256],
    ]);
    if (
      new Set(value.files.map((file) => file.path)).size !== 4 ||
      new Set(value.attempts.map((trial) => trial.trial_id)).size !== value.attempts.length ||
      value.files.some(
        (file) =>
          expected.get(file.path) !== file.sha256 ||
          file.bytes >
            (file.path === 'controller/diagnostic.json'
              ? 65536
              : file.path === 'controller/task-stop.json'
                ? 524288
                : 262144),
      )
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Task admission inventory must retain its exact control evidence.',
      });
    }
  });
