import { z } from 'zod';
import { sha256Schema } from '../inputs.schema.ts';
import { supervisorIdentitySchema } from '../worker.schema.ts';

export const containerIdentitySchema = sha256Schema;
export const containerImageIdSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const containerIntentSchema = z
  .object({
    schema_version: z.literal(1),
    protocol: z.literal('owned_container_remove_v1'),
    kind: z.enum([
      'probe_v1',
      'rootless_build_v1',
      'rootless_build_oci_v2',
      'rootless_build_disk_v3',
    ]),
    engine_version: z.literal('29.9.2'),
    engine_commit: z.literal('0367cbe'),
    engine_api: z.literal('1.56'),
    operation_id: z.uuid(),
    name: z.string().regex(/^malm-prep-[a-f0-9-]+$/u),
    preparation_sha256: sha256Schema,
    args_sha256: sha256Schema,
    environment_sha256: sha256Schema,
    spec_sha256: sha256Schema,
    image_id: containerImageIdSchema,
    controller: supervisorIdentitySchema,
    resource_sha256: sha256Schema,
    cgroup_parent: z.string(),
    cgroup: z.string(),
    created_at: z.iso.datetime(),
  })
  .strict();
export const containerIssuedSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    requested_at: z.iso.datetime(),
  })
  .strict();
export const containerCreatedSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    container_id: containerIdentitySchema,
    spec_sha256: sha256Schema,
  })
  .strict();
export const containerRunningSchema = z
  .object({
    schema_version: z.literal(1),
    created_sha256: sha256Schema,
    process: supervisorIdentitySchema,
    cgroup: z.string(),
  })
  .strict();
export const containerAuthorizedSchema = z
  .object({
    schema_version: z.literal(1),
    created_sha256: sha256Schema,
    authority: z.literal('may_have_started'),
    authorized_at: z.iso.datetime(),
  })
  .strict();
export const containerRemovedSchema = z
  .object({
    schema_version: z.literal(1),
    created_sha256: sha256Schema,
    container_id: containerIdentitySchema,
    running_sha256: sha256Schema.nullable(),
    start_authorized: z.boolean(),
    cgroup_empty: z.literal(true),
    container_removed: z.literal(true),
    diagnostic_complete: z
      .boolean()
      .describe(
        'Final bounded diagnostic snapshot after settled Start and terminal exit; never full log history.',
      ),
    exit_code: z.number().int().nullable(),
    observed_at: z.iso.datetime(),
  })
  .strict();

export const containerFenceSchema = z
  .object({ schema_version: z.literal(1), preparation_sha256: sha256Schema })
  .strict();
