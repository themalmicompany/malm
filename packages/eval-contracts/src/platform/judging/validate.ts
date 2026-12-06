import type { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import type { judgeWorkRequestSchema } from '../execution.schema.ts';
import type { workerGradeCheckpointSchema } from '../grading/checkpoint.schema.ts';
import type { workerSavedCheckpointSchema } from '../rerun/checkpoint.schema.ts';
import { resourceIdSchema } from '@malm/contracts';

/** Validate judging-only additions, then reuse the ordinary immutable grading checks. */
export const judgeBaselineProjection = (
  manifest: z.infer<typeof workerGradeCheckpointSchema>,
  baseline: z.infer<typeof workerSavedCheckpointSchema>,
  request: z.infer<typeof judgeWorkRequestSchema>,
) => {
  const invalid = () => new Error('Judging checkpoint differs from its pinned task evidence.');
  const revisions = new Map(
    request.grading_revisions.map((revision) => [revision.trial_id, revision]),
  );
  const original = new Map(baseline.files.map((file) => [file.path, file]));
  const statePaths = new Set<string>();
  const attempts = manifest.attempts.map((attempt) => {
    const before = baseline.attempts.find((before) => before.trial_id === attempt.trial_id);
    const revision = revisions.get(attempt.trial_id);
    if (!before) {
      throw invalid();
    }
    if (!revision) {
      return attempt;
    }
    if (original.get(revision.source_state.path)?.sha256 !== revision.source_state.sha256) {
      throw invalid();
    }
    const parts = revision.source_state.path.split('/');
    if (
      parts[0] !== 'judgments' ||
      parts[1] !== attempt.trial_id ||
      parts[2] !== 'executions' ||
      !resourceIdSchema.safeParse(parts[3]).success ||
      (!(parts.length === 5 && parts[4] === 'state.json') &&
        !(
          parts.length === 6 &&
          parts[4] === 'revisions' &&
          resourceIdSchema.safeParse(parts[5]?.replace(/\.json$/u, '')).success &&
          parts[5]?.endsWith('.json')
        ))
    ) {
      throw invalid();
    }
    const path = `${parts.slice(0, 4).join('/')}/revisions/${request.request_id}.json`;
    statePaths.add(path);
    if (original.has(path)) {
      throw invalid();
    }
    if (manifest.status === 'completed' && attempt.judge_state?.path !== path) {
      throw invalid();
    }
    if (
      attempt.judge_state?.path === path &&
      !manifest.files.some(
        (file) => file.path === path && file.sha256 === attempt.judge_state?.sha256,
      )
    ) {
      throw invalid();
    }
    if (
      attempt.judge_state?.path !== path &&
      !isDeepStrictEqual(attempt.judge_state, before.judge_state)
    ) {
      throw invalid();
    }
    const restored = { ...attempt };
    if (before.judge_state) {
      restored.judge_state = before.judge_state;
    } else {
      delete restored.judge_state;
    }
    return restored;
  });
  const files = manifest.files.filter((file) => {
    if (original.has(file.path)) {
      return true;
    }
    if (statePaths.has(file.path)) {
      return false;
    }
    const parts = file.path.split('/');
    if (parts[0] !== 'judgments') {
      return true;
    }
    if (
      parts.length !== 6 ||
      !revisions.has(parts[1] ?? '') ||
      !resourceIdSchema.safeParse(parts[2]).success ||
      parts[3] !== 'attempts' ||
      !resourceIdSchema.safeParse(parts[4]).success ||
      ![
        'attempt.json',
        'prompt.md',
        'schema.json',
        'raw-output.txt',
        'reviewer.log',
        'session-usage.json',
      ].includes(parts[5] ?? '')
    ) {
      throw invalid();
    }
    return false;
  });
  return {
    manifest: { ...manifest, attempts, files },
    request: {
      ...request,
      action: 'grade' as const,
      grading_revisions: request.grading_revisions.map((revision) => ({
        trial_id: revision.trial_id,
        attempt: revision.attempt,
        grade_id: revision.grade_id,
        created_at: revision.created_at,
      })),
    },
  };
};
