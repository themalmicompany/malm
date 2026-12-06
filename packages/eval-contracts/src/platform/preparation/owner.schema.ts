import { z } from 'zod';
import { sha256Schema } from '../inputs.schema.ts';
import { workerScopeSchema } from '../worker.schema.ts';
import { hostedEvalConfigSchema } from '../evaluation.schema.ts';
import { executionResourcesSchema, rerunWorkRequestSchema } from '../execution.schema.ts';

export const preparationTimeoutSeconds = 0;
// Retain the values carried by older sealed preparation receipts.
export const preparationTimeoutSchema = z.union([
  z.literal(600),
  z.literal(1200),
  z.literal(preparationTimeoutSeconds),
]);

export const preparationOptionsSchema = z
  .object({
    directory: z.string().startsWith('/').max(4096),
    resources: executionResourcesSchema,
    owner: z
      .object({
        org_id: z.uuid(),
        evaluation_id: z.uuid(),
        execution_id: z.uuid(),
        request_id: z.uuid(),
        owner_epoch: z.number().int().positive(),
        config_sha256: sha256Schema,
        input_sha256: sha256Schema,
      })
      .strict(),
  })
  .strict();
export const preparationOwnerSchema = preparationOptionsSchema
  .extend({ schema_version: z.literal(1) })
  .strict();

export type PreparationOptions = z.infer<typeof preparationOptionsSchema>;

export const workerPreparationRequestSchema = z
  .object({
    ...workerScopeSchema.shape,
    org_id: z.uuid(),
    evaluation_id: z.uuid(),
    input_directory: z.string().startsWith('/var/lib/malm/work/orgs/'),
    preparation_directory: z.string().startsWith('/var/lib/malm/work/orgs/'),
    input_sha256: sha256Schema,
    resources: executionResourcesSchema,
    config: hostedEvalConfigSchema,
    image_export: z.literal('oci_v1').optional(),
    protected_addresses: z
      .array(z.union([z.ipv4(), z.ipv6()]))
      .max(32)
      .optional(),
    environment: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u), z.string().min(1).max(65536))
      .refine(
        (value) =>
          Object.keys(value).length <= 64 && Buffer.byteLength(JSON.stringify(value)) <= 262144,
      )
      .optional(),
    frozen_baseline: rerunWorkRequestSchema.shape.baseline.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const root = `/var/lib/malm/work/orgs/${value.org_id}/evaluations/${value.evaluation_id}/executions/${value.execution_id}`;
    if (
      value.config.evaluation_id !== value.evaluation_id ||
      value.input_directory !== `${root}/inputs` ||
      value.preparation_directory !==
        `${root}/supervisor/preparations/${String(value.owner_epoch)}-${value.request_id}` ||
      (value.frozen_baseline &&
        value.frozen_baseline.checkpoint.key !==
          `orgs/${value.org_id}/evaluations/${value.evaluation_id}/executions/${value.execution_id}/checkpoints/${value.frozen_baseline.manifest_sha256}/manifest.json`)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Preparation paths must belong to this exact execution request and epoch.',
      });
    }
  });
