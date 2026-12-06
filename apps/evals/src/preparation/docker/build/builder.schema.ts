import { z } from 'zod';
import { builderArchiveSchema, sha256Schema, supervisorIdentitySchema } from '@malm/eval-contracts';
import {
  containerConfigSchema,
  containerHostSchema,
  containerInspectionSchema,
} from '../containers/containers.schema.ts';
import { ownedImageIdentitySchema } from './export.schema.ts';

export {
  builderArchiveSchema,
  builderLoadIntentSchema,
  builderLoadConfirmedSchema,
  builderLoadForbiddenSchema,
} from '@malm/eval-contracts';

export const builderImageSchema = ownedImageIdentitySchema.extend({
  Config: z.object({ User: z.literal('1000:1000'), Env: z.array(z.string()) }),
});

export const ownedBuildExecutionSchema = z
  .object({
    signal: z.instanceof(AbortSignal).optional(),
    logPath: z.string().startsWith('/').max(4096).optional(),
    maxBuffer: z
      .number()
      .int()
      .positive()
      .max(8 * 1024 ** 2)
      .optional(),
    encoding: z.enum(['buffer', 'utf8']).optional(),
  })
  .strict();
export type OwnedBuildExecution = z.infer<typeof ownedBuildExecutionSchema>;
export const builderExtraHostSchema = z.object({
  Tmpfs: z
    .record(z.string(), z.string())
    .nullish()
    .transform((value) => value ?? {}),
  MaskedPaths: z.array(z.string()),
  ReadonlyPaths: z.array(z.string()),
});
export const builderSpecSchema = containerConfigSchema.extend({
  HostConfig: containerHostSchema.extend(builderExtraHostSchema.shape),
});
export const builderInspectionSchema = containerInspectionSchema.extend({
  HostConfig: containerHostSchema.extend(builderExtraHostSchema.shape),
});
export const builderProfileSchema = z
  .object({
    schema_version: z.literal(1),
    kind: z.enum(['rootless-build-v1', 'rootless-build-oci-v2', 'rootless-build-disk-v3']),
    operation_id: z.uuid(),
    preparation_sha256: sha256Schema,
    resource_sha256: sha256Schema,
    name: z.string(),
    image_id: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    native_spec_sha256: sha256Schema,
    full_spec_sha256: sha256Schema,
    seccomp_sha256: sha256Schema,
    recipe_sha256: sha256Schema,
    contexts: z
      .array(
        z
          .object({
            name: z.string(),
            reference: z.string(),
            image_id: z.string(),
            digest: z.string(),
            directory: z.string(),
            bytes: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(32),
    extra: builderExtraHostSchema,
    local_internal_exception: z.boolean(),
  })
  .strict();
export const builderClientFactSchema = z
  .object({
    schema_version: z.literal(1),
    phase: z.enum(['create', 'inspect', 'build', 'load']),
    file_limit_bytes: z.number().int().positive().optional(),
    unit: z.string(),
    profile_sha256: sha256Schema,
    args_sha256: sha256Schema,
    authority: z.literal('may_have_started'),
    process: supervisorIdentitySchema.nullable(),
    state: z.enum(['issued', 'acknowledged', 'client_uncertain']),
    settled: z.boolean(),
    exit_code: z.number().int().nullable(),
    stdout_sha256: sha256Schema.nullable(),
    stderr_sha256: sha256Schema.nullable(),
    observed_at: z.iso.datetime(),
  })
  .strict();
export const builderReadySchema = z
  .object({
    schema_version: z.literal(1),
    profile_sha256: sha256Schema,
    daemon: supervisorIdentitySchema,
    cgroup: z.string(),
    no_new_privileges: z.literal(true),
    seccomp_filter: z.literal(true),
    observed_at: z.iso.datetime(),
  })
  .strict();

export const builderArchiveResultSchema = builderArchiveSchema.omit({
  schema_version: true,
  profile_sha256: true,
  build_receipt_sha256: true,
  fsize_limit: true,
});
