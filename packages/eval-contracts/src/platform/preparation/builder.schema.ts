import { z } from 'zod';
import { evalInterfaceSchema, evalSourceSchema } from '../../config/eval-config.schema.ts';
import { preparedEvalCandidateSchema } from '../../preparation/prepared-eval-candidate.schema.ts';
import { sha256Schema } from '../inputs.schema.ts';
import { preparationImageExportSchema } from './image.schema.ts';

const imageDigestSchema = preparationImageExportSchema.shape.digest;
const imagePlatformSchema = preparationImageExportSchema.shape.platform;

export const builderArchiveSchema = z
  .object({
    schema_version: z.literal(1),
    profile_sha256: sha256Schema,
    build_receipt_sha256: sha256Schema,
    archive: z.string().startsWith('/'),
    archive_sha256: sha256Schema,
    bytes: z.number().int().positive(),
    metadata_sha256: sha256Schema,
    root_digest: imageDigestSchema,
    config_digest: imageDigestSchema,
    platform: imagePlatformSchema,
    tag: z.string().nullable(),
    image_name: z.string().nullable(),
    fsize_limit: z.number().int().positive(),
  })
  .strict();

export const builderLoadIntentSchema = z
  .object({
    schema_version: z.literal(1),
    profile_sha256: sha256Schema,
    archive_receipt_sha256: sha256Schema,
    archive_sha256: sha256Schema,
    root_digest: imageDigestSchema,
    config_digest: imageDigestSchema,
    tag: z.string().nullable(),
    platform: imagePlatformSchema,
    authority: z.literal('may_have_imported'),
    issued_at: z.iso.datetime(),
  })
  .strict();

export const builderLoadConfirmedSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    client_receipt_sha256: sha256Schema,
    archive_receipt_sha256: sha256Schema,
    image_id: imageDigestSchema,
    tag: z.string().nullable(),
    observed_at: z.iso.datetime(),
  })
  .strict();

export const builderLoadForbiddenSchema = z
  .object({
    schema_version: z.literal(1),
    profile_sha256: sha256Schema,
    removed_sha256: sha256Schema,
    load_never_issued: z.literal(true),
    observed_at: z.iso.datetime(),
  })
  .strict();

/** The most bytes a single uploaded local executable may contribute to a build. */
export const preparationLocalSourceBytesLimit = 128 * 1024 ** 2;
/** The fixed builder path the controller streams a verified local executable into. */
export const preparationLocalSourcePath = '/builder/local-source';

const positiveBytes = z.number().int().positive();
const preparationLocalSourceSchema = z
  .object({
    sha256: sha256Schema,
    bytes: positiveBytes.max(preparationLocalSourceBytesLimit),
  })
  .strict();
const builderEvidenceSchema = z.object({ bytes: positiveBytes, sha256: sha256Schema }).strict();
const builderArchiveEvidenceSchema = builderEvidenceSchema.extend({
  path: z.string().regex(/^candidate-build-[A-Za-z0-9]+\/candidate\.tar$/u),
});
const builderProbeEvidenceSchema = builderEvidenceSchema.extend({
  path: z.string().regex(/^candidate-build-[A-Za-z0-9]+\/probes\/(?:verified|file-[0-9]+)$/u),
});

export const preparationBuilderRequestSchema = z
  .object({
    /** Absent only for a remote HTTP MCP server, which has nothing to build. */
    source: evalSourceSchema.optional(),
    interface: evalInterfaceSchema,
    record_cli: z.boolean(),
    /** The verified local executable the controller streamed to `preparationLocalSourcePath`. */
    local_source: preparationLocalSourceSchema.optional(),
    runtime_base: z
      .object({
        archive: z.literal('/builder/base.tar.gz'),
        digest: imageDigestSchema,
        sha256: sha256Schema,
        bytes: positiveBytes,
        unpacked_bytes: positiveBytes,
        platform: imagePlatformSchema,
        installations: z.array(z.string().min(1)).min(1),
      })
      .strict(),
    disk_bytes: positiveBytes,
    timeout_ms: z.number().int().positive().max(2147483647),
  })
  .strict()
  .superRefine((request, context) => {
    if (request.source === undefined && request.interface.kind !== 'mcp-http') {
      context.addIssue({
        code: 'custom',
        path: ['source'],
        message: 'Only a remote HTTP MCP server may omit its source.',
      });
    }
    if (request.source?.kind === 'local' && request.local_source === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['local_source'],
        message: 'A local CLI source requires the verified local source bytes and checksum.',
      });
    }
    if (request.source?.kind !== 'local' && request.local_source !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['local_source'],
        message: 'local_source is only valid for a local CLI source.',
      });
    }
  });

export const preparationBuilderResultSchema = z
  .object({
    candidate: preparedEvalCandidateSchema,
    digest: imageDigestSchema,
    config_digest: imageDigestSchema,
    archive: builderArchiveEvidenceSchema,
    probes: z.array(builderProbeEvidenceSchema).min(1).max(16),
  })
  .strict()
  .refine(({ archive, probes }) => {
    const prefix = archive.path.slice(0, -'candidate.tar'.length) + 'probes/';
    const paths = probes.map(({ path }) => path);
    return (
      paths.includes(prefix + 'verified') &&
      new Set(paths).size === paths.length &&
      paths.every((path) => path.startsWith(prefix))
    );
  }, 'The candidate archive and probe inventory must come from the same builder output.')
  .refine(
    ({ candidate, config_digest }) => candidate.runtime.image_id === config_digest,
    'The candidate image ID must match the validated OCI config.',
  );
