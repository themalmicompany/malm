import { z } from 'zod';
import { actorSchema, resourceIdSchema, traceparentSchema } from '@malm/contracts';
import { sha256Schema, inputPathSchema, checkpointReferenceSchema } from '../inputs.schema.ts';
import { evaluationResultsArtifactSchema } from '../../results/evaluation-results-artifact.schema.ts';

export const publicationSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{2,79}$/u);
export const publicationFileSchema = z
  .object({
    name: z.string().regex(/^(?:report\.html|results\.json|traces\/[a-zA-Z0-9-]+\.json)$/u),
    path: inputPathSchema,
    bytes: z
      .number()
      .int()
      .nonnegative()
      .max(32 * 1024 ** 2),
    sha256: sha256Schema,
  })
  .strict();
export const publicReportProjectionSchema = z
  .object({
    title: z.string().min(1).max(200),
    summary: z.string().min(1).max(4000),
    results: evaluationResultsArtifactSchema,
  })
  .strict();
export const publicDefinitionProjectionSchema = z
  .object({
    schema_version: z.literal(1),
    title: z.string().min(1).max(200),
    summary: z.string().min(1).max(4000),
    scenarios: z
      .array(
        z.object({ name: z.string().min(1).max(200), description: z.string().max(8000) }).strict(),
      )
      .max(64),
  })
  .strict();
const approval = z
  .object({
    request_id: resourceIdSchema,
    expected_publication_request_id: resourceIdSchema.nullable(),
    public_slug: publicationSlugSchema,
    source_sha256: sha256Schema,
    approved_content_sha256: sha256Schema,
    is_reviewed: z.literal(true),
  })
  .strict();
export const publishReportSchema = approval
  .extend({
    projection: publicReportProjectionSchema,
    files: z.array(publicationFileSchema).min(1).max(66),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      new Set(value.files.map((file) => file.name)).size !== value.files.length ||
      value.files.reduce((total, file) => total + file.bytes, 0) > 64 * 1024 ** 2
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Publication file inventory must be unique and bounded.',
      });
    }
  });
export const publishDefinitionSchema = approval
  .extend({
    revision: z.number().int().positive(),
    projection: publicDefinitionProjectionSchema,
  })
  .strict();
export const publicationBundleSchema = z
  .object({
    kind: z.enum(['report', 'definition']),
    slug: publicationSlugSchema,
    revision: sha256Schema,
    projection: z.union([publicReportProjectionSchema, publicDefinitionProjectionSchema]),
    files: z.array(publicationFileSchema).max(66),
  })
  .strict();
export const publicationStateSchema = z
  .object({
    request_id: resourceIdSchema,
    phase: z.enum(['pending', 'published', 'purge_pending', 'withdrawn']),
    traceparent: traceparentSchema.optional(),
    approval: z.union([publishReportSchema, publishDefinitionSchema]).nullable(),
    approved: checkpointReferenceSchema.nullable(),
    source: checkpointReferenceSchema.nullable(),
    published_by: actorSchema,
    requested_at: z.iso.datetime(),
    published_at: z.iso.datetime().nullable(),
  })
  .strict();
const publicationSubjectKindSchema = z.enum(['evaluation', 'execution']);
const publicationVisibilitySchema = z.enum(['private', 'public']);
/** One publication row: the shareable subject, its slug and its promotion state. */
export const publicationResourceSchema = z
  .object({
    id: resourceIdSchema,
    org_id: resourceIdSchema,
    subject_kind: publicationSubjectKindSchema,
    subject_id: resourceIdSchema,
    visibility: publicationVisibilitySchema,
    slug: publicationSlugSchema,
    state: publicationStateSchema,
    published_by: actorSchema,
    published_at: z.iso.datetime().nullable(),
    withdrawn_at: z.iso.datetime().nullable(),
  })
  .strict();
export const publicationListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: resourceIdSchema.optional(),
  })
  .strict();
export const publicationResourceParamsSchema = z
  .object({ orgId: resourceIdSchema, publicationId: resourceIdSchema })
  .strict();
export const publicationListSchema = z
  .object({
    items: z.array(publicationResourceSchema).max(100),
    next_cursor: resourceIdSchema.nullable(),
  })
  .strict();
/** Create body: the approval plus the subject the publication points at. */
export const publishReportRequestSchema = publishReportSchema
  .extend({ subject_kind: z.literal('execution'), subject_id: resourceIdSchema })
  .strict();
export const publishDefinitionRequestSchema = publishDefinitionSchema
  .extend({ subject_kind: z.literal('evaluation'), subject_id: resourceIdSchema })
  .strict();
export const publicationCreateSchema = z.discriminatedUnion('subject_kind', [
  publishReportRequestSchema,
  publishDefinitionRequestSchema,
]);
export const publicPublicationSchema = z
  .object({
    kind: z.enum(['report', 'definition']),
    slug: publicationSlugSchema,
    revision: sha256Schema,
    projection: z.union([publicReportProjectionSchema, publicDefinitionProjectionSchema]),
    files: z.array(publicationFileSchema.omit({ path: true })).max(66),
  })
  .strict();
export const publicationParamsSchema = z
  .object({ slug: publicationSlugSchema, '*': z.string().optional() })
  .strict();
