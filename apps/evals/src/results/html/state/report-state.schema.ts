import { z } from 'zod';
export const reportPointerSchema = z.object({ revision: z.uuid() }).strict();

const availableSavedReportSchema = z
  .object({
    status: z.literal('available'),
    generated_at: z.iso.datetime(),
    source_signature: z.string(),
    html_sha256: z.string(),
    results_sha256: z.string().optional(),
  })
  .strict();

const failedSavedReportSchema = z
  .object({ status: z.literal('failed'), message: z.string(), hint: z.string() })
  .strict();

export const savedReportSchema = z.discriminatedUnion('status', [
  availableSavedReportSchema,
  failedSavedReportSchema,
]);

export const htmlReportStatusSchema = z
  .object({
    status: z.enum(['available', 'missing', 'stale', 'failed']),
    path: z.string(),
    generated_at: z.string().optional(),
    message: z.string().optional(),
    hint: z.string().optional(),
  })
  .strict();

export type HtmlReportStatus = z.infer<typeof htmlReportStatusSchema>;
