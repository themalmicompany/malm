import { describe, expect, test } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import {
  candidate as preparedCandidate,
  config,
} from '../../apps/evals/src/execution/rerun.fixture.ts';
import { readExecution } from '../../apps/api/src/evals/executions/service.ts';
import {
  pinTrialLaunch,
  recordTrialSandbox,
  grantTrialStart,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import {
  holdTrialFinalization,
  expireControllerAttempts,
} from '../../apps/api/src/evals/executions/controller/ownership-release.ts';
import {
  finishTrialCaptureFile,
  finishTrialCaptureVerification,
  planTrialCapture,
  reserveTrialCaptureFile,
  reserveTrialCaptureVerification,
} from '../../apps/api/src/evals/executions/controller/capture/plans.ts';
import { applyTrialCapture } from '../../apps/api/src/evals/executions/controller/capture/plans-apply.ts';
import { releaseCapturedTrial } from '../../apps/api/src/evals/executions/controller/capture/plans-release.ts';
import { acknowledgeTrialReleaseReceipt } from '../../apps/api/src/evals/executions/controller/capture/receipts.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { readTrialProgress } from '../../apps/api/src/evals/executions/history/trials.ts';
import { trialCaptureKey } from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerTrialCheckpointSchema } from '@malm/eval-contracts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';

import {
  useControllerDatabase,
  org,
  evaluation,
  admin,
  controller,
  api,
  intent,
  own,
} from './controller-ownership.fixture.ts';
import {
  captureJson,
  captureManifest,
  startedTrial,
  stopProof,
  uploadCapture,
} from './controller-ownership-capture-release.fixture.ts';

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: capture release',
  () => {
    useControllerDatabase();

    test('records capture timing at upload-plan and checkpoint commit, not at stop or release', async () => {
      const scope = await own();
      const timing = async () => {
        const row = (
          await admin.execute(
            sql`SELECT extract(epoch FROM capture_committed_at)*1000 AS plan,extract(epoch FROM checkpoint_applied_at)*1000 AS applied FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0];
        const millis = (value: unknown) => (value === null ? null : Number(value));
        return { plan: millis(row?.['plan']), applied: millis(row?.['applied']) };
      };
      const wait = async () =>
        (
          await admin.transaction((client) =>
            readTrialProgress(client, org, evaluation, scope.execution_id, { wait: true }),
          )
        ).wait;
      const read = (includeWait = false) =>
        inOrganization(
          api,
          { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org },
          (client, organization) =>
            readExecution(client, organization, {
              params: { orgId: org, evaluationId: evaluation, executionId: scope.execution_id },
              ...(includeWait ? { includeWait: true } : {}),
            }),
        );
      const readStatus = async () => {
        const execution = await inOrganization(
          api,
          { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org },
          (client, organization) =>
            readExecution(client, organization, {
              params: { orgId: org, evaluationId: evaluation, executionId: scope.execution_id },
              includeStatus: true,
            }),
        );
        expect.assert(execution.kubernetes_status);
        return execution.kubernetes_status;
      };
      expect(await timing()).toStrictEqual({ plan: null, applied: null });
      expect(await wait()).toBeUndefined();
      await admin.execute(
        sql`UPDATE malm.execution_states SET preparation=${toJsonValue(preparedCandidate)}::jsonb WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`,
      );
      const launch = intent();
      await pinTrialLaunch(controller, scope, kubernetesIntentRecord(launch));
      const identity = {
        namespace: launch.namespace,
        name: launch.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'malm-k3s-a',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      const sandbox = kubernetesSandboxRecord(identity, launch.intent_id);
      await recordTrialSandbox(controller, scope, sandbox);
      await grantTrialStart(controller, scope, { identity: sandbox });
      const reserved = (
        await admin.execute(
          sql`SELECT capture FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
        )
      ).rows[0]?.['capture'];
      const stoppedAt = Date.now() - 2000;
      const stop = kubernetesProofRecord({
        identity,
        node_runtime_absent: true,
        observed_at: new Date(stoppedAt).toISOString(),
      });
      await holdTrialFinalization(controller, scope, { proof: stop });
      expect(await timing()).toStrictEqual({ plan: null, applied: null });
      expect(await wait()).toStrictEqual({
        code: 'observation_missing',
        message:
          'Retained trials have no stored stop or capture-stage observation; their stop and release cannot be verified from retained state.',
        trials: 1,
      });
      expect(
        (
          await admin.execute(
            sql`SELECT capture FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0]?.['capture'],
      ).toStrictEqual(reserved);

      const record = `trials/${scope.trial_id}/attempts/${String(scope.attempt)}/trial.json`;
      const manifest = controllerTrialCheckpointSchema.parse({
        ...scope,
        evaluation_id: evaluation,
        owner_epoch: scope.controller_epoch,
        protocol: 'trial_capture_v1',
        schema_version: 1,
        sequence: 1,
        status: 'completed',
        action_revision: 1,
        config_sha256: canonicalJson(toJsonValue({ ...config, evaluation_id: evaluation })).hash,
        input_sha256: 'a'.repeat(64),
        preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
        release_hash: launch.artifact_sha256,
        attempts: [
          {
            trial_id: scope.trial_id,
            attempt: scope.attempt,
            status: 'completed',
            record,
            grade: null,
            recovery: { status: 'not_started', envelope: null, missing: [] },
          },
        ],
        files: [
          { path: 'execution.json', bytes: 10, sha256: 'e'.repeat(64) },
          { path: record, bytes: 10, sha256: 'f'.repeat(64) },
        ],
      });
      const encoded = canonicalJson(toJsonValue(manifest));
      const verified = {
        key: trialCaptureKey(manifest, encoded.hash),
        bytes: encoded.bytes.byteLength,
        sha256: encoded.hash,
      };
      await planTrialCapture(controller, scope, { manifest, stop });
      const planned = await timing();
      expect(planned.plan).not.toBeNull();
      expect(planned.applied).toBeNull();
      await planTrialCapture(controller, scope, { manifest, stop });
      expect(await timing()).toStrictEqual(planned);
      expect(await wait()).toStrictEqual({
        code: 'awaiting_capture',
        message: 'Runtime stop is recorded. Evidence capture is still pending.',
        trials: 1,
      });
      expect(await readStatus()).toMatchObject({
        stage: 'finalizing',
        stop: { verified: 1, not_started: 0, unverified: 0 },
        capture: { complete: 0, pending: 1, unavailable: 0 },
        release: { verified: 0, pending_receipt: 0, not_started: 0, unreleased: 1, unverified: 0 },
        wait: {
          code: 'awaiting_capture',
          message: 'Runtime stop is recorded. Evidence capture is still pending.',
          trials: 1,
        },
      });
      const setAttemptStatus = (status: 'unknown' | 'finalizing') =>
        admin.execute(sql`UPDATE malm.attempts SET status=${status}
      WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}
        AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`);
      await setAttemptStatus('unknown');
      expect((await wait())?.code).toBe('awaiting_capture');
      await setAttemptStatus('finalizing');
      const idle = await read();
      expect.assert(idle);
      expect(idle.progress.wait).toBeUndefined();
      const stopped = await read(true);
      expect(stopped.progress.wait).toStrictEqual({
        code: 'awaiting_capture',
        message: 'Runtime stop is recorded. Evidence capture is still pending.',
        trials: 1,
      });

      const capture = {
        protocol: 'trial_capture_state_v1',
        state: 'verified',
        reserved_bytes: 0,
        reserved_operations: 0,
        manifest,
        sha256: encoded.hash,
        completed: [],
        active: null,
        verified,
        stop_proof: stop,
        release_proof: null,
        release_receipt_pending: false,
      };
      await admin.execute(
        sql`UPDATE malm.attempts SET capture=${toJsonValue(capture)}::jsonb WHERE execution_id=${scope.execution_id}`,
      );
      await applyTrialCapture(controller, scope, encoded.hash);
      const applied = await timing();
      expect(applied.plan).toBe(planned.plan);
      expect.assert(applied.applied !== null && planned.plan !== null);
      expect(applied.applied).toBeGreaterThanOrEqual(planned.plan);
      await applyTrialCapture(controller, scope, encoded.hash);
      expect(await timing()).toStrictEqual(applied);
      expect(await wait()).toStrictEqual({
        code: 'awaiting_release',
        message: 'Evidence capture is complete; workspace release is not yet committed.',
        trials: 1,
      });
      expect(await readStatus()).toMatchObject({
        capture: { complete: 1, pending: 0, unavailable: 0 },
        stop: { verified: 1, not_started: 0, unverified: 0 },
        release: { verified: 0, pending_receipt: 0, not_started: 0, unreleased: 1, unverified: 0 },
      });

      await releaseCapturedTrial(
        controller,
        scope,
        kubernetesProofRecord({
          identity,
          acknowledgement_sha256: encoded.hash,
          workspace_absent: true,
          observed_at: new Date(stoppedAt + 1000).toISOString(),
        }),
      );
      expect(await timing()).toStrictEqual(applied);
      expect(await wait()).toBeUndefined();
      expect(
        (
          await admin.execute(
            sql`SELECT retention_state,released_at IS NOT NULL AS released FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows,
      ).toStrictEqual([{ retention_state: 'released', released: true }]);
      expect(await readStatus()).toMatchObject({
        capture: { complete: 1, pending: 0, unavailable: 0 },
        stop: { verified: 1, not_started: 0, unverified: 0 },
        release: { verified: 0, pending_receipt: 1, not_started: 0, unreleased: 0, unverified: 0 },
        wait: {
          code: 'awaiting_receipt',
          message:
            'Trial release is committed; the release acknowledgement receipt is still pending.',
          trials: 1,
        },
      });
      await acknowledgeTrialReleaseReceipt(controller, scope);
      expect(await readStatus()).toMatchObject({
        release: { verified: 1, pending_receipt: 0, not_started: 0, unreleased: 0, unverified: 0 },
        wait: null,
      });
    });

    test('a capture that outlives the trial lease still plans, uploads and applies its checkpoint', async () => {
      const trial = await startedTrial();
      const { scope } = trial;
      const stop = stopProof(trial.identity);
      await holdTrialFinalization(controller, scope, { proof: stop });
      // Only the runtime renews the lease, so expiry can run between the hold and the plan.
      await admin.execute(
        sql`UPDATE malm.attempts SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE execution_id=${scope.execution_id}`,
      );
      expect(await expireControllerAttempts(controller)).toStrictEqual([
        { execution_id: scope.execution_id, trial_id: scope.trial_id, attempt: scope.attempt },
      ]);
      const captured = await uploadCapture(trial, stop);
      expect((await applyTrialCapture(controller, scope, captured.hash)).state).toBe('applied');
      expect(
        (
          await admin.execute(
            sql`SELECT status,retention_state,checkpoint FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows,
      ).toStrictEqual([
        { status: 'completed', retention_state: 'captured', checkpoint: captured.reference },
      ]);
    });

    test('an interrupted capture upload takes over an expired transfer and skips completed files', async () => {
      const { scope, launch, identity } = await startedTrial();
      const stop = stopProof(identity);
      await holdTrialFinalization(controller, scope, { proof: stop });
      const manifest = captureManifest(scope, launch);
      const encoded = canonicalJson(toJsonValue(manifest));
      await planTrialCapture(controller, scope, { manifest, stop });
      const usage = async () =>
        (
          await admin.execute(
            sql`SELECT s.uploaded_bytes AS worker_uploaded_bytes,s.upload_operations AS worker_upload_operations,s.reserved_bytes AS output_reserved_bytes,s.reserved_operations AS output_reserved_operations FROM malm.executions e JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE e.id=${scope.execution_id}`,
          )
        ).rows[0];
      const transfers = async () =>
        (
          await admin.execute(
            sql`SELECT capture->'active' AS active,capture->'completed' AS completed FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0];
      const planAt = async () =>
        (
          await admin.execute(
            sql`SELECT capture_committed_at AS capture_upload_plan_committed_at FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0]?.['capture_upload_plan_committed_at'];
      const planned = await planAt();
      expect.assert(planned);
      expect(await usage()).toStrictEqual({
        worker_uploaded_bytes: '0',
        worker_upload_operations: 0,
        output_reserved_bytes: '0',
        output_reserved_operations: 0,
      });

      const first = await reserveTrialCaptureFile(controller, scope, {
        hash: encoded.hash,
        index: 0,
      });
      expect.assert(first);
      expect(await transfers()).toStrictEqual({ active: first.transfer, completed: [] });
      expect(await usage()).toStrictEqual({
        worker_uploaded_bytes: '10',
        worker_upload_operations: 2,
        output_reserved_bytes: '0',
        output_reserved_operations: 0,
      });
      await expect(
        reserveTrialCaptureFile(controller, scope, { hash: encoded.hash, index: 0 }),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      expect(await transfers()).toStrictEqual({ active: first.transfer, completed: [] });

      await admin.execute(
        sql`UPDATE malm.attempts SET capture=jsonb_set(capture,'{active,expires_at}',to_jsonb(${Date.now() - 1000}::bigint)) WHERE execution_id=${scope.execution_id}`,
      );
      // An expired transfer is abandoned, not refunded: the takeover charges the file again.
      const takeover = await reserveTrialCaptureFile(controller, scope, {
        hash: encoded.hash,
        index: 0,
      });
      expect.assert(takeover);
      expect(takeover.transfer.id).not.toBe(first.transfer.id);
      expect(await transfers()).toStrictEqual({ active: takeover.transfer, completed: [] });
      expect(await usage()).toStrictEqual({
        worker_uploaded_bytes: '20',
        worker_upload_operations: 4,
        output_reserved_bytes: '0',
        output_reserved_operations: 0,
      });
      // The interrupted uploader is refused while its takeover is still in flight.
      await expect(
        finishTrialCaptureFile(controller, scope, {
          hash: encoded.hash,
          index: 0,
          token: first.transfer.id,
          success: true,
        }),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      expect(await transfers()).toStrictEqual({ active: takeover.transfer, completed: [] });

      const finished = await finishTrialCaptureFile(controller, scope, {
        hash: encoded.hash,
        index: 0,
        token: takeover.transfer.id,
        success: true,
      });
      expect(finished.active).toBeNull();
      expect(finished.completed).toStrictEqual([{ index: 0, transfer_id: takeover.transfer.id }]);
      const completed = await captureJson(scope.execution_id);
      await finishTrialCaptureFile(controller, scope, {
        hash: encoded.hash,
        index: 0,
        token: takeover.transfer.id,
        success: true,
      });
      expect(await captureJson(scope.execution_id)).toStrictEqual(completed);
      await expect(
        finishTrialCaptureFile(controller, scope, {
          hash: encoded.hash,
          index: 0,
          token: first.transfer.id,
          success: true,
        }),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      expect(
        await reserveTrialCaptureFile(controller, scope, { hash: encoded.hash, index: 0 }),
      ).toBeNull();
      expect(await usage()).toStrictEqual({
        worker_uploaded_bytes: '20',
        worker_upload_operations: 4,
        output_reserved_bytes: '0',
        output_reserved_operations: 0,
      });

      const second = await reserveTrialCaptureFile(controller, scope, {
        hash: encoded.hash,
        index: 1,
      });
      expect.assert(second);
      expect(await usage()).toStrictEqual({
        worker_uploaded_bytes: '30',
        worker_upload_operations: 6,
        output_reserved_bytes: '0',
        output_reserved_operations: 0,
      });
      await finishTrialCaptureFile(controller, scope, {
        hash: encoded.hash,
        index: 1,
        token: second.transfer.id,
        success: true,
      });
      expect(await transfers()).toStrictEqual({
        active: null,
        completed: [
          { index: 0, transfer_id: takeover.transfer.id },
          { index: 1, transfer_id: second.transfer.id },
        ],
      });

      const verification = await reserveTrialCaptureVerification(controller, scope, encoded.hash);
      expect.assert(verification);
      expect(verification.state.active).toStrictEqual(verification.transfer);
      await expect(
        reserveTrialCaptureVerification(controller, scope, encoded.hash),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      await admin.execute(
        sql`UPDATE malm.attempts SET capture=jsonb_set(capture,'{active,expires_at}',to_jsonb(${Date.now() - 1000}::bigint)) WHERE execution_id=${scope.execution_id}`,
      );
      const retried = await reserveTrialCaptureVerification(controller, scope, encoded.hash);
      expect.assert(retried);
      expect(retried.transfer.id).not.toBe(verification.transfer.id);
      const reference = {
        key: trialCaptureKey(manifest, encoded.hash),
        bytes: encoded.bytes.byteLength,
        sha256: encoded.hash,
      };
      await expect(
        finishTrialCaptureVerification(controller, scope, {
          hash: encoded.hash,
          token: verification.transfer.id,
          reference,
        }),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      await finishTrialCaptureVerification(controller, scope, {
        hash: encoded.hash,
        token: retried.transfer.id,
        reference,
      });
      const verified = await captureJson(scope.execution_id);
      await finishTrialCaptureVerification(controller, scope, {
        hash: encoded.hash,
        token: retried.transfer.id,
        reference,
      });
      expect(await captureJson(scope.execution_id)).toStrictEqual(verified);

      const appliedAt = async () =>
        (
          await admin.execute(
            sql`SELECT checkpoint_applied_at AS capture_checkpoint_applied_at,status,retention_state FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0];
      const applied = await applyTrialCapture(controller, scope, encoded.hash);
      expect(applied.state).toBe('applied');
      expect(applied.completed).toStrictEqual([
        { index: 0, transfer_id: takeover.transfer.id },
        { index: 1, transfer_id: second.transfer.id },
      ]);
      const stamp = await appliedAt();
      expect(stamp?.['status']).toBe('completed');
      expect(stamp?.['retention_state']).toBe('captured');
      await applyTrialCapture(controller, scope, encoded.hash);
      expect(await appliedAt()).toStrictEqual(stamp);
      await planTrialCapture(controller, scope, { manifest, stop });
      expect(await planAt()).toStrictEqual(planned);
    });
  },
);
