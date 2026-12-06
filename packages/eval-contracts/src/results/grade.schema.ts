import { z } from 'zod';
import { mtestRequirementsSchema } from '../config/eval-config.schema.ts';
import {
  gradingPolicySchema,
  gradingRevisionSchema,
  independentGradingBasisSchema,
} from './grading-policy.schema.ts';

// One grading revision for the trial identified by execution_id and trial_id.

const text = z.string().min(1);

export const checkEvidenceReferenceSchema = z
  .object({
    path: text.describe(
      'Saved evidence file, relative to the run directory. Readers must enforce path containment.',
    ),
    pointer: z
      .string()
      .optional()
      .describe('JSON Pointer to the supporting record, when the source is JSON.'),
    line: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('One-based record line for JSONL or text evidence.'),
  })
  .strict();

const findingFields = {
  requirement_id: text,
  observation: z
    .json()
    .describe(
      'Observed values needed for this check; null when unavailable. Not a copy of the full history.',
    ),
  explanation: text,
  evidence: z.array(checkEvidenceReferenceSchema),
};
const passedCheckFindingSchema = z
  .object({
    ...findingFields,
    verdict: z.literal('pass'),
    evidence: z.array(checkEvidenceReferenceSchema).min(1),
  })
  .strict();
const failedCheckFindingSchema = z
  .object({
    ...findingFields,
    verdict: z.literal('fail'),
    evidence: z.array(checkEvidenceReferenceSchema).min(1),
  })
  .strict();
const ungradableCheckFindingSchema = z
  .object({ ...findingFields, verdict: z.literal('ungradable') })
  .strict();
const errorCheckFindingSchema = z
  .object({
    ...findingFields,
    verdict: z.literal('error'),
    error: z.object({ code: text, message: text, hint: text }).strict(),
  })
  .strict();

export const checkFindingSchema = z.discriminatedUnion('verdict', [
  passedCheckFindingSchema,
  failedCheckFindingSchema,
  ungradableCheckFindingSchema,
  errorCheckFindingSchema,
]);

export const checkResultsSchema = z
  .object({
    requirements: mtestRequirementsSchema.describe(
      'Exact configured requirements. Each finding refers to its expectation here by requirement_id.',
    ),
    findings: z.array(checkFindingSchema),
  })
  .strict()
  .superRefine((results, context) => {
    const expected = new Set(results.requirements.map((requirement) => requirement.id));
    const seen = new Set<string>();
    results.findings.forEach((finding, index) => {
      if (!expected.has(finding.requirement_id)) {
        context.addIssue({
          code: 'custom',
          path: ['findings', index, 'requirement_id'],
          message: `Unknown requirement "${finding.requirement_id}". Findings must refer to this trial's saved requirements.`,
        });
      }
      if (seen.has(finding.requirement_id)) {
        context.addIssue({
          code: 'custom',
          path: ['findings', index, 'requirement_id'],
          message: `Duplicate finding for "${finding.requirement_id}". Save one finding per requirement, combining its field comparisons.`,
        });
      }
      seen.add(finding.requirement_id);
    });
  });

const reviewFields = {
  expectation_id: text,
  expectation: text,
  explanation: text,
  supporting_interaction: text.nullable(),
  evidence: z.array(checkEvidenceReferenceSchema),
};
const independentReviewSchema = z
  .object({
    ...reviewFields,
    grade: z.enum(['passed', 'failed', 'ungradable']),
    attribution: z.literal('independent_judge'),
    judgment: gradingRevisionSchema.extend({ judgment_id: z.uuid(), attempt_id: z.uuid() }),
  })
  .strict();
const unavailableReviewSchema = z
  .object({
    ...reviewFields,
    grade: z.enum(['pending', 'error']),
    attribution: z.literal('independent_judge'),
    judgment: z.null(),
  })
  .strict();
export const gradeReviewSchema = z.union([independentReviewSchema, unavailableReviewSchema]);

export const gradeSchema = z
  .object({
    grade_id: z.uuid(),
    execution_id: text,
    trial_id: text,
    created_at: z.iso.datetime(),
    grader: z.object({ name: text, version: text }).strict(),
    grading_policy: gradingPolicySchema,
    basis: independentGradingBasisSchema.optional(),
    checks: checkResultsSchema,
    reviews: z.array(gradeReviewSchema),
    limitations: z.array(text),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.reviews.some((review) => review.judgment !== null) &&
      (!value.basis?.task_execution_id || !value.basis.evidence || !value.basis.checks)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['basis'],
        message:
          'Accepted independent reviews require the exact execution, frozen evidence and deterministic check revisions.',
      });
    }
  })
  .describe(
    'One grading revision for one trial. Execution status and agent feedback remain separate. Scenario verdicts are derived from findings; run pass rates count graded trials, never individual requirements.',
  );

export type CheckFinding = z.infer<typeof checkFindingSchema>;
export type Grade = z.infer<typeof gradeSchema>;

export default gradeSchema;
