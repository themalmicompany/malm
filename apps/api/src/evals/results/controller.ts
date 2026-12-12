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
import type {
  controllerActionClaimSchema,
  controllerResultHeadSchema,
  Sandbox,
  SandboxProof,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { controllerResultRowSchema } from './controller.schema.ts';
import { trialCaptureKey, trialCapturePrefix } from '../executions/controller/capture/verify.ts';
import { sandbox } from '../executions/controller/sandbox/adapter.ts';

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

/** A sandbox record the deployed adapter cannot read is schema drift, not lost evidence. */
const stoppedSandbox = (proof: SandboxProof, recorded: Sandbox) => {
  try {
    return sandbox.stopped(proof, recorded);
  } catch {
    throw new ControllerResultShapeUnavailable();
  }
};

export type ExecutionScope = Pick<
  z.infer<typeof controllerActionClaimSchema>,
  'org_id' | 'evaluation_id' | 'execution_id'
>;
type ControllerResultRow = z.infer<typeof controllerResultRowSchema>;
type Capture = ControllerResultRow['capture'];
type VerifiedCapture = Capture & {
  manifest: NonNullable<Capture['manifest']>;
  verified: NonNullable<Capture['verified']>;
  stop_proof: NonNullable<Capture['stop_proof']>;
};

const captureIsApplied = (capture: Capture): capture is VerifiedCapture =>
  capture.manifest !== null &&
  capture.state === 'applied' &&
  capture.verified !== null &&
  capture.stop_proof !== null;

/** The sealed manifest names this execution's scope, config, preparation and inputs. */
const manifestDiffersFromExecution = (
  row: ControllerResultRow,
  manifest: VerifiedCapture['manifest'],
) =>
  controllerScopeSchema.keyof().options.some((key) => manifest[key] !== row[key]) ||
  manifest.evaluation_id !== row.evaluation_id ||
  manifest.action_revision > row.action_revision ||
  manifest.config_sha256 !== canonicalJson(toJsonValue(row.config_snapshot)).hash ||
  manifest.preparation_sha256 !== canonicalJson(toJsonValue(row.preparation)).hash ||
  manifest.input_sha256 !== row.input_manifest.sha256;

/** The verified reference is the attempt's checkpoint and the stop proof is for its sandbox. */
const captureDiffersFromCheckpoint = (row: ControllerResultRow, capture: VerifiedCapture) =>
  !stoppedSandbox(capture.stop_proof, row.sandbox) ||
  canonicalJson(toJsonValue(row.checkpoint)).hash !==
    canonicalJson(toJsonValue(capture.verified)).hash ||
  capture.verified.sha256 !== capture.sha256 ||
  capture.verified.key !== trialCaptureKey(capture.manifest, capture.verified.sha256) ||
  capture.verified.bytes !== canonicalJson(toJsonValue(capture.manifest)).bytes.byteLength;

const requireVerifiedCapture = (row: ControllerResultRow) => {
  const capture = row.capture;
  if (
    !captureIsApplied(capture) ||
    !row.checkpoint ||
    manifestDiffersFromExecution(row, capture.manifest) ||
    captureDiffersFromCheckpoint(row, capture)
  ) {
    throw unavailable();
  }
  return capture;
};

const resultHeadDiffersFromCapture = (
  head: z.infer<typeof controllerResultHeadSchema>,
  capture: VerifiedCapture,
) =>
  head.manifest_sha256 !== capture.sha256 ||
  head.action_revision !== capture.manifest.action_revision ||
  head.sequence !== capture.manifest.sequence ||
  head.status !== capture.manifest.status ||
  canonicalJson(toJsonValue(head.checkpoint)).hash !==
    canonicalJson(toJsonValue(capture.verified)).hash ||
  canonicalJson(toJsonValue(head.stop_proof)).hash !==
    canonicalJson(toJsonValue(capture.stop_proof)).hash;

const requireResultHead = (row: ControllerResultRow, capture: VerifiedCapture) => {
  const head = row.result_head;
  if (
    !head ||
    head.protocol !== 'controller_results_v1' ||
    controllerScopeSchema.keyof().options.some((key) => head[key] !== row[key]) ||
    resultHeadDiffersFromCapture(head, capture)
  ) {
    throw unavailable();
  }
};

/** Resolve durable acknowledgement under tenant RLS; no object I/O holds its transaction. */
export const readControllerResultRow = async (
  client: Transaction,
  { org_id: org, evaluation_id: evaluation, execution_id: execution }: ExecutionScope,
  attempt?: { trial_id: string; attempt: number },
) => {
  const match = attempt
    ? sql`a.trial_id=${attempt.trial_id} AND a.attempt=${attempt.attempt}`
    : sql`a.trial_id=s.result_head->>'trial_id' AND a.attempt::text=s.result_head->>'attempt'`;
  const result =
    await client.execute(sql`SELECT a.org_id,a.execution_id,a.trial_id,a.attempt AS attempt,
    a.request_id,a.controller_id,a.controller_epoch,a.checkpoint,a.capture,a.sandbox,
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
  const capture = requireVerifiedCapture(row);
  const manifest = capture.manifest;
  if (!attempt) {
    requireResultHead(row, capture);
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
  { store, bucket }: { store: ObjectStore; bucket: string },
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
