import type { WebGradeCheck } from './schema/web-checks.schema.ts';
import type { WebGradeEvidence } from './schema/web-evidence.schema.ts';

export function check(
  id: string,
  gradeCheck: string,
  outcome: WebGradeCheck['outcome'],
  why: string,
  fixSuggestion: string,
  evidence: WebGradeEvidence[],
): WebGradeCheck {
  return {
    id,
    grade_check: gradeCheck,
    outcome,
    why,
    fix_suggestion: fixSuggestion,
    evidence,
  };
}
