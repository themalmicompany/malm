import { judgeBaselineProjection } from '../judging/validate.ts';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { workerSavedCheckpointSchema } from '../rerun/checkpoint.schema.ts';
import type {
  gradeWorkRequestSchema,
  renderWorkRequestSchema,
  judgeWorkRequestSchema,
} from '../execution.schema.ts';
import type { workerGradeCheckpointSchema } from './checkpoint.schema.ts';

export const validateGradeBaseline = (
  manifest: z.infer<typeof workerGradeCheckpointSchema>,
  baseline: z.infer<typeof workerSavedCheckpointSchema>,
  request: z.infer<
    typeof gradeWorkRequestSchema | typeof renderWorkRequestSchema | typeof judgeWorkRequestSchema
  >,
): void => {
  if (request.action === 'judge') {
    const projected = judgeBaselineProjection(manifest, baseline, request);
    validateGradeBaseline(projected.manifest, baseline, projected.request);
    return;
  }
  const reject = () => {
    throw new Error('Grading checkpoint differs from its accepted saved evidence.');
  };
  if (
    !isDeepStrictEqual(manifest.baseline, request.baseline) ||
    canonicalJson(toJsonValue(baseline)).hash !== request.baseline.manifest_sha256 ||
    manifest.source_owner_epoch !==
      ('source_owner_epoch' in baseline ? baseline.source_owner_epoch : baseline.owner_epoch) ||
    manifest.org_id !== baseline.org_id ||
    manifest.evaluation_id !== baseline.evaluation_id ||
    manifest.execution_id !== baseline.execution_id ||
    manifest.config_sha256 !== baseline.config_sha256 ||
    manifest.input_sha256 !== baseline.input_sha256 ||
    manifest.preparation_sha256 !== baseline.preparation_sha256 ||
    manifest.redaction_checked !== baseline.redaction_checked ||
    !isDeepStrictEqual(manifest.ephemeral_redaction_sha256, baseline.ephemeral_redaction_sha256) ||
    manifest.request_id !== request.request_id ||
    manifest.action_revision !== request.action_revision ||
    manifest.action_revision <= baseline.action_revision ||
    manifest.owner_epoch <= baseline.owner_epoch ||
    !['completed', 'failed', 'cancelled'].includes(baseline.status) ||
    baseline.attempts.some((attempt) => ['queued', 'running'].includes(attempt.status)) ||
    (request.action === 'render' &&
      manifest.status === 'completed' &&
      manifest.result_revision !== request.request_id) ||
    manifest.attempts.length !== baseline.attempts.length
  ) {
    reject();
  }
  const revisions = new Map(
    request.grading_revisions.map((revision) => [revision.trial_id, revision]),
  );
  const added = new Set<string>();
  for (const original of baseline.attempts) {
    const current = manifest.attempts.find((attempt) => attempt.trial_id === original.trial_id);
    const revision = revisions.get(original.trial_id);
    const path = revision ? `grades/${revision.trial_id}/${revision.grade_id}.json` : null;
    if (path && baseline.files.some((file) => file.path === path)) {
      reject();
    }
    if (revision && revision.attempt !== original.attempt) {
      reject();
    }
    if (!current || !isDeepStrictEqual({ ...current, grade: original.grade }, original)) {
      reject();
    }
    if (current && current.grade !== original.grade) {
      if (!path || current.grade !== path) {
        reject();
      }
      if (path) {
        added.add(path);
      }
    }
    if (manifest.status === 'completed' && revision && current?.grade !== path) {
      reject();
    }
    if (revision) {
      revisions.delete(original.trial_id);
    }
  }
  if (revisions.size) {
    reject();
  }
  const reportFiles = new Set<string>();
  if (manifest.result_revision) {
    if (
      manifest.result_revision !== request.request_id ||
      !manifest.redaction_checked ||
      manifest.status !== 'completed'
    ) {
      reject();
    }
    const prefix = `results/revisions/${manifest.result_revision}/`;
    for (const name of ['manifest.json', 'report-state.json', 'report.html', 'results.json']) {
      const path = `${prefix}${name}`;
      if (
        !manifest.files.some((file) => file.path === path) ||
        baseline.files.some((file) => file.path === path)
      ) {
        reject();
      }
      reportFiles.add(path);
    }
    for (const attempt of manifest.attempts) {
      const path = `${prefix}traces/${attempt.trial_id}.json`;
      if (manifest.files.some((file) => file.path === path)) {
        reportFiles.add(path);
      }
    }
  }
  const originalFiles = new Map(baseline.files.map((file) => [file.path, file]));
  for (const file of manifest.files) {
    const original = originalFiles.get(file.path);
    if (original) {
      if (!isDeepStrictEqual(file, original) || added.has(file.path)) {
        reject();
      }
      originalFiles.delete(file.path);
    } else if (!added.delete(file.path) && !reportFiles.delete(file.path)) {
      reject();
    }
  }
  if (originalFiles.size || added.size || reportFiles.size) {
    reject();
  }
};
