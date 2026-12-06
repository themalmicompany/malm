import { z } from 'zod';
import { sha256Schema } from '../../inputs.schema.ts';
import { supervisorIdentitySchema } from '../../worker.schema.ts';

export const scratchIdentitySchema = z.object({ device: z.string(), inode: z.string() }).strict();
export const scratchIntentSchema = z
  .object({
    schema_version: z.literal(1),
    container_intent_sha256: sha256Schema,
    resource_sha256: sha256Schema,
    controller: supervisorIdentitySchema,
    unit: z.string().regex(/^malmscratch[a-f0-9]{32}\.service$/u),
    bytes: z
      .number()
      .int()
      .min(128 * 1024 ** 2),
    filesystem: z.literal('ext4').optional(),
    image: scratchIdentitySchema,
    mountpoint: scratchIdentitySchema,
  })
  .strict();
export const scratchIssuedSchema = z.object({ intent_sha256: sha256Schema }).strict();
export const scratchMountSchema = z
  .object({
    target: z.string(),
    source: z.string(),
    fstype: z.enum(['fuse.ext4', 'ext4']),
    options: z.string(),
    id: z.number().int().positive(),
  })
  .strict();
export const scratchActiveSchema = z
  .object({
    intent_sha256: sha256Schema,
    invocation_id: z.string().regex(/^[a-f0-9]{32}$/u),
    process: supervisorIdentitySchema,
    cgroup_inode: z.string(),
    mount: scratchMountSchema,
  })
  .strict();
export const scratchClosedSchema = z
  .object({
    intent_sha256: sha256Schema,
    helper_stopped: z.literal(true),
    filesystem_unmounted: z.literal(true),
  })
  .strict();
export const scratchRemovedSchema = z
  .object({
    closed_sha256: sha256Schema,
    cache_absent: z.literal(true),
  })
  .strict();

export const scratchAbsentSchema = z
  .object({
    container_intent_sha256: sha256Schema,
    helper_stopped: z.literal(true),
    filesystem_unmounted: z.literal(true),
    cache_absent: z.literal(true),
  })
  .strict();
const scratchNeverCreatedSchema = z
  .object({ kind: z.literal('never_created'), absent: scratchAbsentSchema })
  .strict();
const scratchRemovedClosureSchema = z
  .object({
    kind: z.literal('removed'),
    intent: scratchIntentSchema,
    issued: scratchIssuedSchema.nullable(),
    active: scratchActiveSchema.nullable(),
    closed: scratchClosedSchema,
    removed: scratchRemovedSchema,
  })
  .strict();
export const scratchClosureSchema = z.discriminatedUnion('kind', [
  scratchNeverCreatedSchema,
  scratchRemovedClosureSchema,
]);
