import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import { sha256Schema } from './inputs.schema.ts';
import { workerScopeSchema } from './worker.schema.ts';
import { checkpointFileSchema } from './checkpoint.schema.ts';
import { trialSelectionSchema } from './execution.schema.ts';

export const workerControllerOutcomeSchema = workerScopeSchema
  .extend({
    schema_version: z.literal(1),
    status: z.enum(['failed', 'cancelled']),
    stage: z.enum(['acceptance', 'inputs']),
    code: z.enum(['WORKER_INPUT_FAILED', 'WORKER_INTERRUPTED', 'WORKER_CANCELLED']),
    control_code: z
      .string()
      .regex(/^CONTROL_[A-Z_]+$/u)
      .max(80)
      .nullable(),
    occurred_at: z.iso.datetime(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.status === 'cancelled') !== (value.code === 'WORKER_CANCELLED') ||
      (value.code === 'WORKER_INPUT_FAILED' && value.stage !== 'inputs')
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Controller failure must describe its actual stage and outcome.',
      });
    }
  });
export const workerControllerFailureSchema = z
  .object({ kind: z.literal('controller'), outcome: workerControllerOutcomeSchema })
  .strict();
export const workerControllerCheckpointSchema = workerScopeSchema
  .extend({
    kind: z.literal('controller'),
    schema_version: z.literal(1),
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    worker_id: resourceIdSchema,
    action_revision: z.number().int().positive(),
    sequence: z.literal(1),
    status: workerControllerOutcomeSchema.shape.status,
    config_sha256: sha256Schema,
    input_sha256: sha256Schema,
    preparation_sha256: z.null(),
    release_hash: sha256Schema,
    attempts: z
      .array(
        trialSelectionSchema
          .pick({ trial_id: true, attempt: true })
          .extend({
            status: z.literal('not_started'),
            record: z.null(),
            grade: z.null(),
            recovery: z
              .object({
                status: z.literal('not_started'),
                envelope: z.null(),
                missing: z.array(z.never()).length(0),
              })
              .strict(),
          })
          .strict(),
      )
      .min(1),
    controller: z
      .object({
        acceptance_sha256: sha256Schema,
        outcome_sha256: sha256Schema,
        no_launch_sha256: sha256Schema,
      })
      .strict(),
    files: z.array(checkpointFileSchema).length(3),
  })
  .strict()
  .superRefine((value, context) => {
    const expected = new Map([
      ['controller/accept-intent.json', value.controller.acceptance_sha256],
      ['controller/outcome.json', value.controller.outcome_sha256],
      ['controller/no-launch.json', value.controller.no_launch_sha256],
    ]);
    if (
      new Set(value.files.map((file) => file.path)).size !== 3 ||
      new Set(value.attempts.map((trial) => trial.trial_id)).size !== value.attempts.length ||
      value.files.some((file) => expected.get(file.path) !== file.sha256 || file.bytes > 1024 ** 2)
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'Controller inventory must retain exactly its bound acceptance, outcome and no-launch evidence.',
      });
    }
  });

export const workerPreparationOutcomeSchema = z
  .object({
    ...workerControllerOutcomeSchema.shape,
    stage: z.literal('preparation'),
    code: z.enum(['WORKER_PREPARATION_FAILED', 'WORKER_INTERRUPTED', 'WORKER_CANCELLED']),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.status === 'cancelled') !== (value.code === 'WORKER_CANCELLED')) {
      context.addIssue({
        code: 'custom',
        message: 'Preparation cancellation must match its outcome.',
      });
    }
  });
export const workerPreparationFailureSchema = z
  .object({ kind: z.literal('preparation'), outcome: workerPreparationOutcomeSchema })
  .strict();
export const workerPreparationCheckpointSchema = z
  .object({
    ...workerControllerCheckpointSchema.shape,
    kind: z.literal('preparation'),
    preparation_sha256: sha256Schema.nullable(),
    controller: z
      .object({
        acceptance_sha256: sha256Schema,
        outcome_sha256: sha256Schema,
        preparation_stop_sha256: sha256Schema,
        diagnostic_sha256: sha256Schema,
      })
      .strict(),
    files: z.array(checkpointFileSchema).length(4),
  })
  .strict()
  .superRefine((value, context) => {
    const expected = new Map([
      ['controller/accept-intent.json', value.controller.acceptance_sha256],
      ['controller/outcome.json', value.controller.outcome_sha256],
      ['controller/preparation-stop.json', value.controller.preparation_stop_sha256],
      ['controller/diagnostic.json', value.controller.diagnostic_sha256],
    ]);
    if (
      new Set(value.files.map((file) => file.path)).size !== 4 ||
      new Set(value.attempts.map((trial) => trial.trial_id)).size !== value.attempts.length ||
      value.files.some(
        (file) =>
          expected.get(file.path) !== file.sha256 ||
          file.bytes > (file.path === 'controller/diagnostic.json' ? 65536 : 262144),
      )
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Preparation inventory must retain exactly its canonical control evidence.',
      });
    }
  });
