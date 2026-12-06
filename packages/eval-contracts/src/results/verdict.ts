import type { z } from 'zod';
import type { gradeSchema } from './grade.schema.ts';
import type { workerCheckpointSchema } from '../platform/checkpoint.schema.ts';

/** Completion describes execution; a verdict also requires complete retained grading. */
export const trialGradeVerdict = (
  attempt: Pick<z.infer<typeof workerCheckpointSchema>['attempts'][number], 'status' | 'recovery'>,
  grade: z.infer<typeof gradeSchema> | null,
): 'passed' | 'failed' | 'incomplete' => {
  if (
    attempt.status !== 'completed' ||
    attempt.recovery.status !== 'complete' ||
    !grade ||
    grade.basis?.task_outcome !== 'completed' ||
    !grade.basis.task_execution_id ||
    !grade.basis.evidence ||
    !grade.basis.checks ||
    grade.checks.findings.length !== grade.checks.requirements.length ||
    !grade.checks.findings.every((finding) => ['pass', 'fail'].includes(finding.verdict)) ||
    !grade.reviews.every(
      (review) => ['passed', 'failed'].includes(review.grade) && review.judgment !== null,
    ) ||
    !(grade.checks.requirements.length || grade.reviews.length)
  ) {
    return 'incomplete';
  }
  return grade.checks.findings.some((finding) => finding.verdict === 'fail') ||
    grade.reviews.some((review) => review.grade === 'failed')
    ? 'failed'
    : 'passed';
};
