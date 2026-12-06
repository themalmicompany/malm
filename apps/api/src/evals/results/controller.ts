import { sql } from 'drizzle-orm';
import type { Transaction } from '../../database/connection.ts';
import {
  ApiError,
  canonicalJson,
  toJsonValue,
  parseJson,
  objectChunkSchema,
} from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  controllerScopeSchema,
  controllerTrialCheckpointSchema,
  nativeCheckpointLimits,
} from '@malm/eval-contracts';
import { controllerResultRowSchema } from './controller.schema.ts';
import { trialCaptureKey, trialCapturePrefix } from '../executions/controller/capture/verify.ts';

const unavailable = () =>
  new ApiError(409, 'TRIAL_CHECKPOINT_UNAVAILABLE', 'Verified trial evidence is unavailable.');

/**
 * The stored row does not match the deployed schema. That is deploy or schema drift and can
 * clear on a rollout, so it is recoverable rather than lost evidence. The public response keeps
 * the same status, code and message through the ApiError fields.
 */
class ControllerResultShapeUnavailable extends ApiError {
  constructor() {
    super(409, 'TRIAL_CHECKPOINT_UNAVAILABLE', 'Verified trial evidence is unavailable.');
  }
}

export const isControllerResultShapeUnavailable = (error: unknown) =>
  error instanceof ControllerResultShapeUnavailable;

/** Resolve durable acknowledgement under tenant RLS; no object I/O holds its transaction. */
export const readControllerResultRow = async (
  client: Transaction,
  org: string,
  evaluation: string,
  execution: string,
  attempt?: { trial_id: string; attempt: number },
) => {
  const match = attempt
    ? sql`a.trial_id=${attempt.trial_id} AND a.attempt=${attempt.attempt}`
    : sql`a.trial_id=s.result_head->>'trial_id' AND a.attempt::text=s.result_head->>'attempt'`;
  const result =
    await client.execute(sql`SELECT a.org_id,a.execution_id,a.trial_id,a.attempt AS attempt,
    a.request_id,a.controller_id,a.controller_epoch,a.checkpoint,a.capture,a.pod_identity,
    e.evaluation_id,e.config AS config_snapshot,e.inputs AS input_manifest,s.preparation,s.result_head,
    (r.request->>'action_revision')::int AS action_revision
    FROM malm.executions e
    JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id
    JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
    JOIN malm.attempts a ON a.execution_id=e.id AND a.org_id=e.org_id
    WHERE e.org_id=${org} AND e.evaluation_id=${evaluation} AND e.id=${execution} AND ${match}`);
  if (!result.rows.length) {
    throw new ApiError(404, 'NOT_FOUND', 'Trial evidence not found.');
  }
  const parsed = controllerResultRowSchema.safeParse(result.rows[0]);
  if (!parsed.success) {
    throw new ControllerResultShapeUnavailable();
  }
  const row = parsed.data;
  const capture = row.capture;
  const manifest = capture.manifest;
  if (
    !manifest ||
    capture.state !== 'applied' ||
    !capture.verified ||
    !row.checkpoint ||
    !capture.stop_proof ||
    controllerScopeSchema.keyof().options.some((key) => manifest[key] !== row[key]) ||
    manifest.evaluation_id !== row.evaluation_id ||
    manifest.action_revision > row.action_revision ||
    manifest.config_sha256 !== canonicalJson(toJsonValue(row.config_snapshot)).hash ||
    manifest.preparation_sha256 !== canonicalJson(toJsonValue(row.preparation)).hash ||
    manifest.input_sha256 !== row.input_manifest.sha256 ||
    canonicalJson(toJsonValue(capture.stop_proof.identity)).hash !==
      canonicalJson(toJsonValue(row.pod_identity)).hash ||
    canonicalJson(toJsonValue(row.checkpoint)).hash !==
      canonicalJson(toJsonValue(capture.verified)).hash ||
    capture.verified.sha256 !== capture.sha256 ||
    capture.verified.key !== trialCaptureKey(manifest, capture.verified.sha256) ||
    capture.verified.bytes !== canonicalJson(toJsonValue(manifest)).bytes.byteLength
  ) {
    throw unavailable();
  }
  if (!attempt) {
    const head = row.result_head;
    if (
      !head ||
      head.protocol !== 'controller_results_v1' ||
      controllerScopeSchema.keyof().options.some((key) => head[key] !== row[key]) ||
      head.manifest_sha256 !== capture.sha256 ||
      head.action_revision !== manifest.action_revision ||
      head.sequence !== manifest.sequence ||
      head.status !== manifest.status ||
      canonicalJson(toJsonValue(head.checkpoint)).hash !==
        canonicalJson(toJsonValue(capture.verified)).hash ||
      canonicalJson(toJsonValue(head.stop_proof)).hash !==
        canonicalJson(toJsonValue(capture.stop_proof)).hash
    ) {
      throw unavailable();
    }
  }
  return {
    runtime: 'kubernetes_v1' as const,
    prefix: trialCapturePrefix(manifest),
    ref: capture.verified,
    manifest,
    config_snapshot: row.config_snapshot,
  };
};

/** Downloads verify canonical bytes against the acknowledged inventory on every read. */
export const readControllerResultCheckpoint = async (
  store: ObjectStore,
  bucket: string,
  row: Awaited<ReturnType<typeof readControllerResultRow>>,
  signal: AbortSignal,
) => {
  const body = await store.readVerified({ bucket, ...row.ref }, signal);
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const part of body) {
      const chunk = Buffer.from(objectChunkSchema.parse(part));
      bytes += chunk.byteLength;
      if (bytes > nativeCheckpointLimits.metadata) {
        throw unavailable();
      }
      chunks.push(chunk);
    }
    const manifest = controllerTrialCheckpointSchema.parse(
      parseJson(Buffer.concat(chunks).toString('utf8')),
    );
    if (
      canonicalJson(toJsonValue(manifest)).hash !== row.ref.sha256 ||
      canonicalJson(toJsonValue(manifest)).hash !== canonicalJson(toJsonValue(row.manifest)).hash
    ) {
      throw unavailable();
    }
    return manifest;
  } catch {
    throw unavailable();
  } finally {
    body.destroy();
  }
};
