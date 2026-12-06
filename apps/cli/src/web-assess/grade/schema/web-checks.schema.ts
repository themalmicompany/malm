import { z } from 'zod';

import { GradeOutcomeCountsSchema, GradeOutcomeSchema, countGradeOutcomes } from './core.schema.ts';
import { WebGradeEvidenceSchema } from './web-evidence.schema.ts';

export const WebGradeCategorySchema = z.enum(['discoverability', 'usability']);
export const WebGradeCheckSchema = z
  .object({
    id: z.string().min(1),
    grade_check: z.string().min(1),
    outcome: GradeOutcomeSchema,
    why: z.string().min(1),
    fix_suggestion: z.string().min(1),
    evidence: z.array(WebGradeEvidenceSchema).min(1),
  })
  .strict();
export type WebGradeCheck = z.infer<typeof WebGradeCheckSchema>;
export const WebGradeCategoryReportSchema = z
  .object({
    id: WebGradeCategorySchema,
    question: z.string().min(1),
    summary: GradeOutcomeCountsSchema,
    checks: z.array(WebGradeCheckSchema).min(1),
  })
  .strict()
  .superRefine((category, context) => {
    const actual = countGradeOutcomes(category.checks.map((check) => check.outcome));
    for (const outcome of GradeOutcomeSchema.options) {
      if (actual[outcome] !== category.summary[outcome]) {
        context.addIssue({
          code: 'custom',
          path: ['summary', outcome],
          message: `Expected ${String(actual[outcome])} ${outcome} checks`,
        });
      }
    }
  });
