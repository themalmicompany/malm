import { sql } from 'drizzle-orm';
import type { Transaction } from '../../database/connection.ts';
import {
  ApiError,
  canonicalJson,
  objectChunkSchema,
  parseJson,
  sameJson,
  toJsonValue,
} from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  controllerActionClaimSchema,
  controllerExecutionCheckpointSchema,
  controllerResultPageSchema,
  checkpointReferenceSchema,
  nativeCheckpointLimits,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import {
  controllerExecutionResultRowSchema,
  controllerExecutionSnapshotSchema,
} from './controller-execution.schema.ts';
import { controllerReportKey } from '../executions/controller/actions/report.ts';
import { capturePrefix } from '../execution-workers/evidence/allocation.ts';

const unavailable = () =>
  new ApiError(
    409,
    'TRIAL_CHECKPOINT_UNAVAILABLE',
    'Parent results are not completely acknowledged yet. Retain the selected trial evidence.',
  );

/** Resolve the protected completed report under tenant RLS, before any object I/O. */
export const readControllerExecutionResultRow = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  baseline?: string,
) => {
  const result = await client.execute(
    sql`SELECT e.config AS config_snapshot,e.inputs AS input_manifest,e.selection->'manifest' AS selection_manifest,
      s.preparation,s.prepared_image IS NOT NULL AS prepared_image_present,s.action AS controller_action,
      s.result_head,s.checkpoint,r.request AS work_request
      FROM malm.executions e
      JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
      LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
      WHERE e.org_id=${org} AND e.evaluation_id=${evaluation} AND e.id=${execution}`,
  );
  if (!result.rows.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Execution not found.');
  }
  const parsed = controllerExecutionResultRowSchema.safeParse(result.rows[0]);
  if (!parsed.success) {
    throw unavailable();
  }
  const row = parsed.data;
  const snapshot = controllerExecutionSnapshotSchema.parse(row);
  if (snapshot.result_head && snapshot.result_head.request_id !== row.work_request.request_id) {
    throw unavailable();
  }
  if (baseline && snapshot.result_head?.manifest_sha256 !== baseline) {
    throw new ApiError(404, 'NOT_FOUND', 'Saved parent evidence not found.');
  }
  const head = snapshot.result_head;
  if (head?.protocol !== 'controller_execution_results_v1') {
    if (row.prepared_image_present || row.controller_action) {
      throw unavailable();
    }
    return null;
  }
  const action = snapshot.controller_action;
  const ref = action?.report?.final_checkpoint;
  if (
    !action ||
    action.phase !== 'report' ||
    action.state !== 'finished' ||
    !ref ||
    !snapshot.checkpoint ||
    !row.selection_manifest ||
    head.org_id !== org ||
    head.evaluation_id !== evaluation ||
    head.execution_id !== execution ||
    head.request_id !== snapshot.work_request.request_id ||
    head.action_revision !== snapshot.work_request.action_revision ||
    !sameJson(controllerActionClaimSchema.strip().parse(head), action.scope) ||
    head.manifest_sha256 !== ref.sha256 ||
    !sameJson(head.checkpoint, ref) ||
    !sameJson(snapshot.checkpoint, ref) ||
    ref.key !== controllerReportKey(action.scope, ref.sha256, 'manifest')
  ) {
    throw unavailable();
  }
  if (baseline && baseline !== ref.sha256) {
    throw new ApiError(404, 'NOT_FOUND', 'Saved parent evidence not found.');
  }
  return {
    scope: action.scope,
    ref,
    head,
    prefix: capturePrefix({ org_id: org, evaluation_id: evaluation, id: execution }),
    config_sha256: canonicalJson(toJsonValue(row.config_snapshot)).hash,
    input_sha256: row.input_manifest.sha256,
    preparation_sha256: row.preparation ? canonicalJson(toJsonValue(row.preparation)).hash : null,
    selection_sha256: row.selection_manifest.sha256,
  };
};

const readMetadata = async <S extends z.ZodType<object>>(
  store: ObjectStore,
  bucket: string,
  ref: z.infer<typeof checkpointReferenceSchema>,
  schema: S,
  signal: AbortSignal,
): Promise<z.infer<S>> => {
  if (ref.bytes > nativeCheckpointLimits.metadata) {
    throw unavailable();
  }
  const body = await store.readVerified({ bucket, ...ref }, signal);
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const part of body) {
      const chunk = Buffer.from(objectChunkSchema.parse(part));
      bytes += chunk.length;
      if (bytes > nativeCheckpointLimits.metadata) {
        throw unavailable();
      }
      chunks.push(chunk);
    }
    const value = schema.parse(parseJson(Buffer.concat(chunks).toString('utf8')));
    if (canonicalJson(toJsonValue(value)).hash !== ref.sha256) {
      throw unavailable();
    }
    return value;
  } finally {
    body.destroy();
  }
};

export const readControllerExecutionCheckpoint = async (
  store: ObjectStore,
  bucket: string,
  row: NonNullable<Awaited<ReturnType<typeof readControllerExecutionResultRow>>>,
  signal: AbortSignal,
) => {
  const manifest = await readMetadata(
    store,
    bucket,
    row.ref,
    controllerExecutionCheckpointSchema,
    signal,
  );
  if (
    !sameJson(controllerActionClaimSchema.strip().parse(manifest), row.scope) ||
    manifest.config_sha256 !== row.config_sha256 ||
    manifest.input_sha256 !== row.input_sha256 ||
    manifest.preparation_sha256 !== row.preparation_sha256 ||
    manifest.selection_sha256 !== row.selection_sha256 ||
    manifest.status !== row.head.status
  ) {
    throw unavailable();
  }
  return manifest;
};

/** Cursors address only bounded, hash-verified pages inside this acknowledged action prefix. */
export const readControllerResultPage = async (
  store: ObjectStore,
  bucket: string,
  row: NonNullable<Awaited<ReturnType<typeof readControllerExecutionResultRow>>>,
  cursor: string | undefined,
  signal: AbortSignal,
) => {
  const manifest = await readControllerExecutionCheckpoint(store, bucket, row, signal);
  let ref = manifest.result_pages;
  if (cursor) {
    try {
      const bytes = Buffer.from(cursor, 'base64url');
      if (bytes.toString('base64url') !== cursor) {
        throw unavailable();
      }
      ref = checkpointReferenceSchema.parse(parseJson(bytes.toString('utf8')));
    } catch {
      throw new ApiError(
        400,
        'EXECUTION_RESULT_CURSOR_INVALID',
        'Use a cursor from this parent result index.',
      );
    }
  }
  if (!ref) {
    return null;
  }
  if (ref.key !== controllerReportKey(row.scope, ref.sha256, 'page')) {
    throw new ApiError(404, 'NOT_FOUND', 'Result page not found.');
  }
  const page = await readMetadata(store, bucket, ref, controllerResultPageSchema, signal);
  if (
    !sameJson(controllerActionClaimSchema.strip().parse(page), row.scope) ||
    page.selection_sha256 !== row.selection_sha256 ||
    page.entries.some((entry) => entry.ordinal >= manifest.progress.total)
  ) {
    throw unavailable();
  }
  return page;
};
