import { z } from 'zod';

export const WebHttpUrlSchema = z.url().refine((value) => {
  const protocol = new URL(value).protocol;
  return protocol === 'http:' || protocol === 'https:';
}, 'Expected an HTTP(S) URL');

const httpResponseEvidenceSchema = z
  .object({
    kind: z.literal('http-response'),
    summary: z.string().min(1),
    url: WebHttpUrlSchema,
    method: z.enum(['GET', 'HEAD']),
    request_headers: z
      .array(z.object({ name: z.string().min(1), value: z.string() }).strict())
      .min(1)
      .optional(),
    status: z.int().min(100).max(599),
    content_type: z.string().min(1).optional(),
  })
  .strict();
const htmlElementEvidenceSchema = z
  .object({
    kind: z.literal('html-element'),
    summary: z.string().min(1),
    url: WebHttpUrlSchema,
    selector: z.string().min(1),
    value: z.string().min(1).optional(),
  })
  .strict();
const declaredLinkEvidenceSchema = z
  .object({
    kind: z.literal('declared-link'),
    summary: z.string().min(1),
    source_url: WebHttpUrlSchema,
    target_url: WebHttpUrlSchema,
    relation: z.string().min(1),
  })
  .strict();
const robotsPolicyEvidenceSchema = z
  .object({
    kind: z.literal('robots-policy'),
    summary: z.string().min(1),
    url: WebHttpUrlSchema,
    crawler: z.string().min(1),
    directives: z.array(z.enum(['allow', 'disallow'])),
  })
  .strict();

export const WebGradeEvidenceSchema = z.discriminatedUnion('kind', [
  httpResponseEvidenceSchema,
  htmlElementEvidenceSchema,
  declaredLinkEvidenceSchema,
  robotsPolicyEvidenceSchema,
]);
export type WebGradeEvidence = z.infer<typeof WebGradeEvidenceSchema>;
