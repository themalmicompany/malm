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
  recordTrialPod,
  grantTrialStart,
  holdTrialFinalization,
  expireControllerAttempts,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import {
  applyTrialCapture,
  finishTrialCaptureFile,
  finishTrialCaptureVerification,
  planTrialCapture,
  releaseCapturedTrial,
  reserveTrialCaptureFile,
  reserveTrialCaptureVerification,
} from '../../apps/api/src/evals/executions/controller/capture/plans.ts';
import {
  acknowledgeTrialReleaseReceipt,
  readTrialReleaseReceipt,
} from '../../apps/api/src/evals/executions/controller/capture/receipts.ts';
import { readTrialProgress } from '../../apps/api/src/evals/executions/history/trials.ts';
import { trialCaptureKey } from '../../apps/api/src/evals/executions/controller/capture/verify.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerTrialCheckpointSchema, type ControllerScope } from '@malm/eval-contracts';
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
      await pinTrialLaunch(controller, scope, launch);
      const identity = {
        namespace: launch.namespace,
        name: launch.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'malm-k3s-a',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      await recordTrialPod(controller, scope, identity);
      await grantTrialStart(controller, scope, identity);
      const reserved = (
        await admin.execute(
          sql`SELECT capture FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
        )
      ).rows[0]?.['capture'];
      const stoppedAt = Date.now() - 2000;
      const stop = {
        identity,
        node_runtime_absent: true as const,
        observed_at: new Date(stoppedAt).toISOString(),
      };
      await holdTrialFinalization(controller, scope, stop);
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
      await planTrialCapture(controller, scope, manifest, stop);
      const planned = await timing();
      expect(planned.plan).not.toBeNull();
      expect(planned.applied).toBeNull();
      await planTrialCapture(controller, scope, manifest, stop);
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

      await releaseCapturedTrial(controller, scope, {
        identity,
        acknowledgement_sha256: encoded.hash,
        workspace_absent: true,
        observed_at: new Date(stoppedAt + 1000).toISOString(),
      });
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

    const captureJson = async (executionId: string) =>
      (
        await admin.execute(
          sql`SELECT capture FROM malm.attempts WHERE execution_id=${executionId}`,
        )
      ).rows[0]?.['capture'];

    const startedTrial = async () => {
      const scope = await own();
      await admin.execute(
        sql`UPDATE malm.execution_states SET preparation=${toJsonValue(preparedCandidate)}::jsonb WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id}`,
      );
      const launch = intent();
      await pinTrialLaunch(controller, scope, launch);
      const identity = {
        namespace: launch.namespace,
        name: launch.pod_name,
        uid: randomUUID(),
        disk_uid: randomUUID(),
        node_name: 'malm-k3s-a',
        node_uid: randomUUID(),
        volume_uid: randomUUID(),
      };
      await recordTrialPod(controller, scope, identity);
      await grantTrialStart(controller, scope, identity);
      return { scope, launch, identity };
    };

    const stopProof = (identity: Awaited<ReturnType<typeof startedTrial>>['identity']) => ({
      identity,
      node_runtime_absent: true as const,
      observed_at: new Date(Date.now() - 2000).toISOString(),
    });

    const captureManifest = (
      scope: ControllerScope,
      launch: ReturnType<typeof intent>,
      outcome: {
        status?: 'completed' | 'failed';
        failure?: { code: string; message: string; next: string };
      } = {},
    ) => {
      const record = `trials/${scope.trial_id}/attempts/${String(scope.attempt)}/trial.json`;
      const status = outcome.status ?? 'completed';
      return controllerTrialCheckpointSchema.parse({
        ...scope,
        evaluation_id: evaluation,
        owner_epoch: scope.controller_epoch,
        protocol: 'trial_capture_v1',
        schema_version: 1,
        sequence: 1,
        status,
        action_revision: 1,
        config_sha256: canonicalJson(toJsonValue({ ...config, evaluation_id: evaluation })).hash,
        input_sha256: 'a'.repeat(64),
        preparation_sha256: canonicalJson(toJsonValue(preparedCandidate)).hash,
        release_hash: launch.artifact_sha256,
        attempts: [
          {
            trial_id: scope.trial_id,
            attempt: scope.attempt,
            status,
            record,
            grade: null,
            ...(outcome.failure ? { failure: outcome.failure } : {}),
            recovery: { status: 'not_started', envelope: null, missing: [] },
          },
        ],
        files: [
          { path: 'execution.json', bytes: 10, sha256: 'e'.repeat(64) },
          { path: record, bytes: 10, sha256: 'f'.repeat(64) },
        ],
      });
    };

    const uploadCapture = async (
      trial: Awaited<ReturnType<typeof startedTrial>>,
      stop: ReturnType<typeof stopProof>,
      outcome: Parameters<typeof captureManifest>[2] = {},
    ) => {
      const manifest = captureManifest(trial.scope, trial.launch, outcome);
      const encoded = canonicalJson(toJsonValue(manifest));
      await planTrialCapture(controller, trial.scope, manifest, stop);
      for (const index of manifest.files.keys()) {
        const reserved = await reserveTrialCaptureFile(
          controller,
          trial.scope,
          encoded.hash,
          index,
        );
        expect.assert(reserved);
        await finishTrialCaptureFile(
          controller,
          trial.scope,
          encoded.hash,
          index,
          reserved.transfer.id,
          true,
        );
      }
      const verification = await reserveTrialCaptureVerification(
        controller,
        trial.scope,
        encoded.hash,
      );
      expect.assert(verification);
      const reference = {
        key: trialCaptureKey(manifest, encoded.hash),
        bytes: encoded.bytes.byteLength,
        sha256: encoded.hash,
      };
      await finishTrialCaptureVerification(
        controller,
        trial.scope,
        encoded.hash,
        verification.transfer.id,
        reference,
      );
      return { manifest, hash: encoded.hash, reference };
    };

    const appliedCapture = async () => {
      const trial = await startedTrial();
      const stop = stopProof(trial.identity);
      await holdTrialFinalization(controller, trial.scope, stop);
      const captured = await uploadCapture(trial, stop);
      const applied = await applyTrialCapture(controller, trial.scope, captured.hash);
      expect(applied.state).toBe('applied');
      return { ...trial, stop, ...captured };
    };

    test('a capture that outlives the trial lease still plans, uploads and applies its checkpoint', async () => {
      const trial = await startedTrial();
      const { scope } = trial;
      const stop = stopProof(trial.identity);
      await holdTrialFinalization(controller, scope, stop);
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
      await holdTrialFinalization(controller, scope, stop);
      const manifest = captureManifest(scope, launch);
      const encoded = canonicalJson(toJsonValue(manifest));
      await planTrialCapture(controller, scope, manifest, stop);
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

      const first = await reserveTrialCaptureFile(controller, scope, encoded.hash, 0);
      expect.assert(first);
      expect(await transfers()).toStrictEqual({ active: first.transfer, completed: [] });
      expect(await usage()).toStrictEqual({
        worker_uploaded_bytes: '10',
        worker_upload_operations: 2,
        output_reserved_bytes: '0',
        output_reserved_operations: 0,
      });
      await expect(
        reserveTrialCaptureFile(controller, scope, encoded.hash, 0),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      expect(await transfers()).toStrictEqual({ active: first.transfer, completed: [] });

      await admin.execute(
        sql`UPDATE malm.attempts SET capture=jsonb_set(capture,'{active,expires_at}',to_jsonb(${Date.now() - 1000}::bigint)) WHERE execution_id=${scope.execution_id}`,
      );
      // An expired transfer is abandoned, not refunded: the takeover charges the file again.
      const takeover = await reserveTrialCaptureFile(controller, scope, encoded.hash, 0);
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
        finishTrialCaptureFile(controller, scope, encoded.hash, 0, first.transfer.id, true),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      expect(await transfers()).toStrictEqual({ active: takeover.transfer, completed: [] });

      const finished = await finishTrialCaptureFile(
        controller,
        scope,
        encoded.hash,
        0,
        takeover.transfer.id,
        true,
      );
      expect(finished.active).toBeNull();
      expect(finished.completed).toStrictEqual([{ index: 0, transfer_id: takeover.transfer.id }]);
      const completed = await captureJson(scope.execution_id);
      await finishTrialCaptureFile(controller, scope, encoded.hash, 0, takeover.transfer.id, true);
      expect(await captureJson(scope.execution_id)).toStrictEqual(completed);
      await expect(
        finishTrialCaptureFile(controller, scope, encoded.hash, 0, first.transfer.id, true),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      expect(await reserveTrialCaptureFile(controller, scope, encoded.hash, 0)).toBeNull();
      expect(await usage()).toStrictEqual({
        worker_uploaded_bytes: '20',
        worker_upload_operations: 4,
        output_reserved_bytes: '0',
        output_reserved_operations: 0,
      });

      const second = await reserveTrialCaptureFile(controller, scope, encoded.hash, 1);
      expect.assert(second);
      expect(await usage()).toStrictEqual({
        worker_uploaded_bytes: '30',
        worker_upload_operations: 6,
        output_reserved_bytes: '0',
        output_reserved_operations: 0,
      });
      await finishTrialCaptureFile(controller, scope, encoded.hash, 1, second.transfer.id, true);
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
        finishTrialCaptureVerification(
          controller,
          scope,
          encoded.hash,
          verification.transfer.id,
          reference,
        ),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      await finishTrialCaptureVerification(
        controller,
        scope,
        encoded.hash,
        retried.transfer.id,
        reference,
      );
      const verified = await captureJson(scope.execution_id);
      await finishTrialCaptureVerification(
        controller,
        scope,
        encoded.hash,
        retried.transfer.id,
        reference,
      );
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
      await planTrialCapture(controller, scope, manifest, stop);
      expect(await planAt()).toStrictEqual(planned);
    });

    test('release refuses another identity or acknowledgement and acknowledges its receipt once', async () => {
      const { scope, identity, hash } = await appliedCapture();
      const proof = {
        identity,
        acknowledgement_sha256: hash,
        workspace_absent: true as const,
        observed_at: new Date(Date.now() - 1000).toISOString(),
      };
      const releaseState = async () =>
        (
          await admin.execute(
            sql`SELECT retention_state,released_at IS NOT NULL AS released,capture->'release_proof' AS proof,capture->>'release_receipt_pending' AS pending FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows;
      const unreleased = [
        { retention_state: 'captured', released: false, proof: null, pending: null },
      ];
      expect(await releaseState()).toStrictEqual(unreleased);
      await expect(
        releaseCapturedTrial(controller, scope, {
          ...proof,
          identity: { ...identity, uid: randomUUID() },
        }),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      await expect(
        releaseCapturedTrial(controller, scope, {
          ...proof,
          acknowledgement_sha256: 'f'.repeat(64),
        }),
      ).rejects.toMatchObject({ code: 'TRIAL_CHECKPOINT_CONFLICT' });
      expect(await releaseState()).toStrictEqual(unreleased);

      const released = await releaseCapturedTrial(controller, scope, proof);
      expect(released.status).toBe('completed');
      expect(released.capture.release_proof).toStrictEqual(proof);
      expect(released.capture.release_receipt_pending).toBe(true);
      expect(released.capture.reserved_bytes).toBe(0);
      expect(released.capture.reserved_operations).toBe(0);
      expect(await releaseState()).toStrictEqual([
        { retention_state: 'released', released: true, proof, pending: 'true' },
      ]);
      await expect(releaseCapturedTrial(controller, scope, proof)).rejects.toMatchObject({
        code: 'TRIAL_SCOPE_STALE',
      });

      const receipt = await readTrialReleaseReceipt(controller, scope);
      expect.assert(receipt);
      expect(receipt.proof).toStrictEqual(proof);
      expect(receipt.status).toBe('completed');
      expect(receipt.capture.state).toBe('applied');
      expect(receipt.capture.release_receipt_pending).toBe(true);

      const versions = async () =>
        (
          await admin.execute(
            sql`SELECT xmin::text AS version,capture->>'release_receipt_pending' AS pending FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0];
      const pending = await versions();
      expect(pending?.['pending']).toBe('true');
      await acknowledgeTrialReleaseReceipt(controller, scope);
      const acknowledged = await versions();
      expect(acknowledged?.['pending']).toBe('false');
      expect(acknowledged?.['version']).not.toBe(pending?.['version']);
      await acknowledgeTrialReleaseReceipt(controller, scope);
      expect(await versions()).toStrictEqual(acknowledged);
      expect(await releaseState()).toStrictEqual([
        { retention_state: 'released', released: true, proof, pending: 'false' },
      ]);
    });

    test('an uncertain finalization records the interruption once while another execution progresses', async () => {
      const { scope, launch, identity } = await startedTrial();
      const stop = stopProof(identity);
      await holdTrialFinalization(controller, scope, stop, true);
      const interruption = async () =>
        (
          await admin.execute(
            sql`SELECT failure AS safe_failure,failure::text AS bytes,status,(SELECT status FROM malm.executions WHERE id=${scope.execution_id}) AS execution_status FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0];
      const recorded = await interruption();
      expect(recorded?.['safe_failure']).toStrictEqual({
        protocol: 'controller_interrupted_runtime_v1',
        scope,
        proof: stop,
      });
      expect(recorded?.['status']).toBe('finalizing');
      expect(recorded?.['execution_status']).toBe('finalizing');
      const bytes = recorded?.['bytes'];
      expect.assert(bytes);
      const retried = { ...stop, observed_at: new Date(Date.now() - 1000).toISOString() };
      await holdTrialFinalization(controller, scope, retried, true);
      expect((await interruption())?.['bytes']).toBe(bytes);

      // An independent execution keeps progressing while this attempt is held as interrupted.
      const other = await appliedCapture();
      expect(other.scope.execution_id).not.toBe(scope.execution_id);
      const held = await interruption();
      expect(held?.['bytes']).toBe(bytes);
      expect(held?.['status']).toBe('finalizing');

      const captured = await uploadCapture({ scope, launch, identity }, retried);
      const applied = await applyTrialCapture(controller, scope, captured.hash);
      expect(applied.state).toBe('applied');
      const finished = await interruption();
      expect(finished?.['status']).toBe('unknown');
      expect(finished?.['execution_status']).toBe('finalizing');
      expect(finished?.['bytes']).toBe(bytes);
    });

    test('a captured task failure never replaces an earlier interruption cause', async () => {
      const { scope, launch, identity } = await startedTrial();
      const stop = stopProof(identity);
      await holdTrialFinalization(controller, scope, stop, true);
      const interruption = async () =>
        (
          await admin.execute(
            sql`SELECT failure AS safe_failure,status FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows[0];
      const recorded = await interruption();
      expect(recorded?.['safe_failure']).toStrictEqual({
        protocol: 'controller_interrupted_runtime_v1',
        scope,
        proof: stop,
      });
      const captured = await uploadCapture({ scope, launch, identity }, stop, {
        status: 'failed',
        failure: {
          code: 'TRIAL_TASK_EXECUTION_FAILED',
          message: 'NetworkConnectionError: stderr: connect ECONNREFUSED',
          next: 'Inspect the retained task evidence for this trial, then retry the execution.',
        },
      });
      const applied = await applyTrialCapture(controller, scope, captured.hash);
      expect(applied.state).toBe('applied');
      const finished = await interruption();
      expect(finished?.['status']).toBe('unknown');
      expect(finished?.['safe_failure']).toStrictEqual(recorded?.['safe_failure']);
    });
  },
);
