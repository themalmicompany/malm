import { expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerTrialCheckpointSchema } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { trialCaptureStateSchema } from '../../apps/api/src/evals/executions/controller/capture/trial-capture.schema.ts';
import { trialCaptureKey } from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { candidate as preparedCandidate } from '../../apps/evals/src/execution/rerun.fixture.ts';
import type { seedCapture } from './controller-capture.seed.fixture.ts';
import {
  artifact,
  evaluation,
  frozen,
  recordPath,
  type CaptureSuite,
} from './controller-capture.constants.fixture.ts';

type Seeded = Awaited<ReturnType<typeof seedCapture>>;

export const expectTransfers = (entries: { index: number; transfer_id: string }[]) => {
  expect(entries.map((entry) => entry.index)).toStrictEqual([0, 1]);
  expect(new Set(entries.map((entry) => entry.transfer_id)).size).toBe(2);
  for (const entry of entries) {
    expect(entry.transfer_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
  }
};

export const captureRow = async (suite: CaptureSuite, scope: ControllerScope) => {
  const { admin } = suite;
  const row = (
    await admin.execute(
      sql`SELECT capture,status,retention_state,checkpoint FROM malm.attempts WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
    )
  ).rows[0];
  return {
    capture: trialCaptureStateSchema.parse(row?.['capture']),
    status: row?.['status'],
    retention_state: row?.['retention_state'],
    checkpoint: row?.['checkpoint'],
  };
};

export const expireCaptureTransfer = async (suite: CaptureSuite, scope: ControllerScope) => {
  const { admin } = suite;
  const { rows } = await admin.execute(
    sql`UPDATE malm.attempts SET capture=jsonb_set(capture,'{active,expires_at}',to_jsonb(${Date.now() - 1000}::bigint)) WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${scope.trial_id} AND attempt=${scope.attempt} RETURNING attempt AS attempt`,
  );
  expect(rows).toStrictEqual([{ attempt: scope.attempt }]);
};

export const expectedCapture = (seeded: Seeded) => {
  const manifest = controllerTrialCheckpointSchema.parse({
    ...seeded.scope,
    protocol: 'trial_capture_v1',
    owner_epoch: seeded.scope.controller_epoch,
    schema_version: 1,
    evaluation_id: evaluation,
    action_revision: 1,
    sequence: 1,
    status: 'failed',
    config_sha256: canonicalJson(toJsonValue(frozen)).hash,
    preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
    input_sha256: 'a'.repeat(64),
    release_hash: artifact,
    attempts: [
      {
        trial_id: seeded.scope.trial_id,
        attempt: seeded.scope.attempt,
        status: 'failed',
        record: recordPath,
        grade: null,
        recovery: { status: 'not_started', envelope: null, missing: [] },
      },
    ],
    files: seeded.files,
  });
  const hash = canonicalJson(toJsonValue(manifest)).hash;
  return {
    manifest,
    hash,
    reference: {
      key: trialCaptureKey(manifest, hash),
      bytes: canonicalJson(toJsonValue(manifest)).bytes.byteLength,
      sha256: hash,
    },
    outcome: {
      manifest_sha256: hash,
      trial_id: seeded.scope.trial_id,
      attempt: seeded.scope.attempt,
      grade_sha256: null,
      verdict: 'incomplete' as const,
    },
  };
};

export const uploadingCapture = (
  seeded: Seeded,
  state: {
    completed: { index: number; transfer_id: string }[];
    active: {
      id: string;
      kind: 'file' | 'verify';
      index: number | null;
      expires_at: number;
    } | null;
  },
) => {
  const expected = expectedCapture(seeded);
  return {
    protocol: 'trial_capture_state_v1' as const,
    state: 'uploading' as const,
    reserved_bytes: 0,
    reserved_operations: 0,
    manifest: expected.manifest,
    sha256: expected.hash,
    completed: state.completed,
    active: state.active,
    verified: null,
    stop_proof: seeded.proof,
    release_proof: null,
  };
};

export const appliedCapture = (
  seeded: Seeded,
  state: { completed: { index: number; transfer_id: string }[] },
) => {
  const expected = expectedCapture(seeded);
  return {
    protocol: 'trial_capture_state_v1' as const,
    state: 'applied' as const,
    reserved_bytes: 0,
    reserved_operations: 0,
    manifest: expected.manifest,
    sha256: expected.hash,
    completed: state.completed,
    active: null,
    verified: expected.reference,
    outcome: expected.outcome,
    stop_proof: seeded.proof,
    release_proof: null,
  };
};
