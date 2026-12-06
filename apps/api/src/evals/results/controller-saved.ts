import { sql } from 'drizzle-orm';
import type { Transaction } from '../../database/connection.ts';
import {
  ApiError,
  canonicalJson,
  objectChunkSchema,
  parseJson,
  toJsonValue,
} from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { checkpointReferenceSchema } from '@malm/eval-contracts';
import {
  controllerSavedTrialCheckpointSchema,
  controllerActionClaimSchema,
  savedCheckpointLimits,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { controllerSavedResultRowSchema } from './controller-saved.schema.ts';
import { capturePrefix } from '../execution-workers/evidence/allocation.ts';

export const controllerSavedKey = (
  scope: z.infer<typeof controllerActionClaimSchema>,
  trialId: string,
  attempt: number,
  hash: string,
) =>
  `${capturePrefix({ org_id: scope.org_id, evaluation_id: scope.evaluation_id, id: scope.execution_id })}/controller-saved/${scope.request_id}/${trialId}/${String(attempt)}/${hash}/manifest.json`;

/** Historical saved revisions keep their own immutable SQL acknowledgement. */
export const readControllerSavedResultRow = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  trial: string,
  attempt: number,
  gradeId: string,
) => {
  const result =
    await client.execute(sql`SELECT e.config AS config,s.preparation AS candidate,e.inputs AS input_manifest,g.native_checkpoint,g.checkpoint,g.outcome,g.grade_id AS grade_id
    FROM malm.trial_actions g JOIN malm.executions e ON e.org_id=g.org_id AND e.id=g.execution_id
    JOIN malm.execution_states s ON s.org_id=g.org_id AND s.execution_id=g.execution_id
    JOIN malm.attempts t ON t.org_id=g.org_id AND t.execution_id=g.execution_id AND t.trial_id=g.trial_id AND t.attempt=g.attempt
    WHERE g.org_id=${org} AND e.evaluation_id=${evaluation} AND g.execution_id=${execution} AND g.trial_id=${trial} AND g.attempt=${attempt} AND g.grade_id=${gradeId}
      AND g.kind IN ('grade','review') AND g.state='verified' AND g.native_checkpoint=t.checkpoint`);
  if (!result.rows.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Saved grading revision not found.');
  }
  const row = controllerSavedResultRowSchema.parse(result.rows[0]);
  const head = row.outcome;
  if (
    head.org_id !== org ||
    head.evaluation_id !== evaluation ||
    head.execution_id !== execution ||
    head.grade_id !== gradeId ||
    head.trial_id !== trial ||
    head.attempt !== attempt ||
    head.source_sha256 !== row.native_checkpoint.sha256 ||
    canonicalJson(toJsonValue(head.checkpoint)).hash !==
      canonicalJson(toJsonValue(row.checkpoint)).hash ||
    row.checkpoint.key !== controllerSavedKey(head, trial, attempt, row.checkpoint.sha256)
  ) {
    throw new ApiError(
      409,
      'GRADE_SCOPE_INVALID',
      'Retain the original acknowledged grading revision.',
    );
  }
  return {
    ...row,
    prefix: capturePrefix({ org_id: org, evaluation_id: evaluation, id: execution }),
  };
};

export const readControllerSavedMetadata = async <S extends z.ZodType<object>>(
  store: ObjectStore,
  bucket: string,
  ref: z.infer<typeof checkpointReferenceSchema>,
  schema: S,
  signal: AbortSignal,
): Promise<z.infer<S>> => {
  if (ref.bytes > savedCheckpointLimits.metadata) {
    throw new ApiError(409, 'GRADE_TOO_LARGE', 'Saved metadata exceeds its bound.');
  }
  const source = await store.readVerified({ bucket, ...ref }, signal);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of source) {
      const bytes = Buffer.from(objectChunkSchema.parse(part));
      size += bytes.length;
      if (size > ref.bytes) {
        throw new ApiError(409, 'GRADE_SCOPE_INVALID', 'Saved metadata changed.');
      }
      chunks.push(bytes);
    }
    const value = schema.parse(parseJson(Buffer.concat(chunks).toString('utf8')));
    if (size !== ref.bytes || canonicalJson(toJsonValue(value)).hash !== ref.sha256) {
      throw new ApiError(409, 'GRADE_SCOPE_INVALID', 'Saved metadata changed.');
    }
    return value;
  } finally {
    source.destroy();
  }
};

export const readControllerSavedCheckpoint = async (
  store: ObjectStore,
  bucket: string,
  row: Awaited<ReturnType<typeof readControllerSavedResultRow>>,
  signal: AbortSignal,
) => {
  const manifest = await readControllerSavedMetadata(
    store,
    bucket,
    row.checkpoint,
    controllerSavedTrialCheckpointSchema,
    signal,
  );
  const head = row.outcome;
  const original = manifest.source;
  const grade = `grades/${head.trial_id}/${row.grade_id}.json`;
  if (
    canonicalJson(toJsonValue(controllerActionClaimSchema.strip().parse(manifest))).hash !==
      canonicalJson(toJsonValue(controllerActionClaimSchema.strip().parse(head))).hash ||
    manifest.source_checkpoint.sha256 !== head.source_sha256 ||
    original.trial_id !== head.trial_id ||
    original.attempt !== head.attempt ||
    original.config_sha256 !== canonicalJson(toJsonValue(row.config)).hash ||
    original.input_sha256 !== row.input_manifest.sha256 ||
    original.preparation_sha256 !== canonicalJson(toJsonValue(row.candidate)).hash ||
    manifest.attempt.grade !== grade ||
    manifest.files.find((f) => f.path === grade)?.sha256 !== head.grade_sha256 ||
    canonicalJson(toJsonValue(manifest.attempt.judge_state ?? null)).hash !==
      canonicalJson(toJsonValue(head.judge_state ?? null)).hash
  ) {
    throw new ApiError(
      409,
      'GRADE_SCOPE_INVALID',
      'Saved grading differs from its original frozen evidence.',
    );
  }
  return manifest;
};
