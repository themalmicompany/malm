import { z } from 'zod';
import { actorSchema, resourceIdSchema, traceparentSchema } from '@malm/contracts';
import { checkpointReferenceSchema, inputPathSchema, sha256Schema } from './inputs.schema.ts';
import { gradeSchema } from '../results/grade.schema.ts';
import { trialRecordSchema } from '../execution/trial-record.schema.ts';
import { trialSelectionSchema } from './trial-selection.schema.ts';

const workRequestBaseSchema = z
  .object({
    request_id: resourceIdSchema,
    request_hash: sha256Schema,
    action_revision: z.number().int().positive(),
    state: z.enum(['queued', 'assigned', 'started', 'finished', 'failed', 'cancelled']),
    requested_by: actorSchema,
    requested_at: z.iso.datetime(),
    traceparent: traceparentSchema.optional(),
  })
  .strict();
export const executeWorkRequestSchema = workRequestBaseSchema
  .extend({ action: z.literal('execute') })
  .strict();
export const gradeWorkRequestSchema = workRequestBaseSchema
  .extend({
    action: z.literal('grade'),
    baseline: z
      .object({ manifest_sha256: sha256Schema, checkpoint: checkpointReferenceSchema })
      .strict(),
    grading_revisions: z
      .array(
        trialRecordSchema
          .pick({ trial_id: true, attempt: true })
          .extend({
            grade_id: gradeSchema.shape.grade_id,
            created_at: gradeSchema.shape.created_at,
          })
          .strict(),
      )
      .min(1)

      .refine(
        (trials) =>
          new Set(trials.map((trial) => trial.trial_id)).size === trials.length &&
          new Set(trials.map((trial) => trial.grade_id)).size === trials.length,
        'Grading requires unique trials and grade revisions.',
      ),
  })
  .strict();
export const renderWorkRequestSchema = gradeWorkRequestSchema
  .extend({
    action: z.literal('render'),
    grading_revisions: z.array(gradeWorkRequestSchema.shape.grading_revisions.element).max(0),
  })
  .strict();
export const judgeWorkRequestSchema = gradeWorkRequestSchema
  .extend({
    action: z.literal('judge'),
    grading_revisions: z
      .array(
        gradeWorkRequestSchema.shape.grading_revisions.element
          .extend({
            source_state: z.object({ path: inputPathSchema, sha256: sha256Schema }).strict(),
          })
          .strict(),
      )
      .min(1)

      .refine(
        (trials) =>
          new Set(trials.map((trial) => trial.trial_id)).size === trials.length &&
          new Set(trials.map((trial) => trial.grade_id)).size === trials.length,
        'Judging requires unique trials and grade revisions.',
      ),
  })
  .strict();
export const rerunWorkRequestSchema = workRequestBaseSchema
  .extend({
    action: z.literal('rerun'),
    baseline: gradeWorkRequestSchema.shape.baseline,
    rerun_trials: z
      .array(trialSelectionSchema.extend({ attempt: z.number().int().min(2).max(2147483647) }))
      .min(1)

      .refine(
        (trials) => new Set(trials.map((trial) => trial.trial_id)).size === trials.length,
        'Select each rerun trial only once.',
      ),
  })
  .strict();

export const workRequestSchema = z.discriminatedUnion('action', [
  executeWorkRequestSchema,
  gradeWorkRequestSchema,
  renderWorkRequestSchema,
  judgeWorkRequestSchema,
  rerunWorkRequestSchema,
]);
