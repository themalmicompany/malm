import { z } from 'zod';

import type { RuntimeValue } from '@malm/contracts';
import {
  GradeEnvelopeSchema,
  GradeOutcomeCountsSchema,
  GradeOutcomeSchema,
  countGradeOutcomes,
} from './core.schema.ts';
import { WebGradeCategoryReportSchema, WebGradeCategorySchema } from './web-checks.schema.ts';
import { WebHttpUrlSchema } from './web-evidence.schema.ts';

export const WebGradeReportSchema = GradeEnvelopeSchema.extend({
  kind: z.literal('web'),
  scope: z
    .object({
      source: z.literal('local-http'),
      cache: z.literal('none'),
      rendering: z.literal('http-response-only'),
      crawling: z.literal('none'),
    })
    .strict(),
  target: z
    .object({
      requested_url: WebHttpUrlSchema,
      final_url: WebHttpUrlSchema,
      origin: WebHttpUrlSchema,
    })
    .strict(),
  summary: GradeOutcomeCountsSchema,
  categories: z.array(WebGradeCategoryReportSchema).length(2),
})
  .strict()
  .superRefine((report, context) => {
    const categoryIds = report.categories.map((category) => category.id);
    for (const category of WebGradeCategorySchema.options) {
      if (categoryIds.filter((id) => id === category).length !== 1) {
        context.addIssue({
          code: 'custom',
          path: ['categories'],
          message: `Include exactly one ${category} category`,
        });
      }
    }
    const actual = countGradeOutcomes(
      report.categories.flatMap((category) => category.checks.map((check) => check.outcome)),
    );
    for (const outcome of GradeOutcomeSchema.options) {
      if (actual[outcome] !== report.summary[outcome]) {
        context.addIssue({
          code: 'custom',
          path: ['summary', outcome],
          message: `Expected ${String(actual[outcome])} ${outcome} checks`,
        });
      }
    }
  });
export type WebGradeReport = z.infer<typeof WebGradeReportSchema>;
export function parseWebGradeReport(value: RuntimeValue): WebGradeReport {
  return WebGradeReportSchema.parse(value);
}
