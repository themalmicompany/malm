import { describe, expect, test } from 'vitest';
// Registers the host mocks, so it loads before any controller module.
import { host } from './controller-capture.host.fixture.ts';
import { join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerExecutionCheckpointSchema,
  controllerTrialExecutionFailureSchema,
  sealTrialSelection,
  trialAt,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import {
  claimTrialAttempt,
  grantTrialStart,
  pinTrialLaunch,
  recordTrialSandbox,
} from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { holdTrialFinalization } from '../../apps/api/src/evals/executions/controller/ownership-release.ts';
import { releaseCapturedTrial } from '../../apps/api/src/evals/executions/controller/capture/plans-release.ts';
import { acknowledgeTrialReleaseReceipt } from '../../apps/api/src/evals/executions/controller/capture/receipts.ts';
import { trialCaptureStateSchema } from '../../apps/api/src/evals/executions/controller/capture/trial-capture.schema.ts';
import { boundCaptureFailures } from '../../apps/api/src/evals/executions/controller/capture/failure.ts';
import {
  claimControllerReport,
  controllerReportKey,
} from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import {
  acknowledgeControllerReportPage,
  grantControllerReportTransfer,
  readControllerReportPage,
} from '../../apps/api/src/evals/executions/controller/actions/report-pages.ts';
import {
  commitControllerReport,
  readControllerReportSummary,
} from '../../apps/api/src/evals/executions/controller/actions/report-commit.ts';
import { controllerAttemptDirectory } from '../../apps/api/src/evals/executions/controller/runtime.ts';
import {
  kubernetesIntentRecord,
  kubernetesProofRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import { computeName } from '../../apps/api/src/evals/executions/controller/runtime/compute-placement.ts';
import { computeAllocationSchema } from '../../apps/api/src/evals/executions/controller/runtime/compute.schema.ts';
import { controllerRequestedFactSchema } from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import { readControllerExecutionResultRow } from '../../apps/api/src/evals/results/controller-execution.ts';
import { readTrialGrades } from '../../apps/api/src/evals/executions/history/grades.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { preparedImageFixture } from './controller-ownership.fixture.ts';
import { useCaptureSuite } from './controller-capture.suite.fixture.ts';
import { evaluation, frozen, org, resources } from './controller-capture.constants.fixture.ts';

const stuckCause = 'Compute capture failed during collect (too_many_files).';

describe.skipIf(!dbUrl)('one of several trials stuck in finalize (#207)', () => {
  const { suite, seed, capture } = useCaptureSuite();

  /** Seeds a two-trial prepared run: the first trial finishes, the second keeps failing capture. */
  const seedTwoTrials = async () => {
    const finished = await seed();
    const { scope } = finished;
    const second = trialAt(scope.execution_id, frozen, 1);
    const selection = sealTrialSelection(frozen, [scope.trial_id, second.trial_id]);
    await suite.admin.execute(
      sql`UPDATE malm.executions SET selection=jsonb_set(selection,'{manifest}',${toJsonValue(selection)}::jsonb),materialized_count=2,is_materialized=true WHERE id=${scope.execution_id}`,
    );
    await suite.admin.execute(
      sql`UPDATE malm.execution_states SET prepared_image=${toJsonValue(preparedImageFixture)}::jsonb WHERE execution_id=${scope.execution_id}`,
    );
    await suite.admin.execute(
      sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status) VALUES (${org},${scope.execution_id},${second.trial_id},1,${scope.request_id},${'a'.repeat(64)},0,0,${second.repetition},'queued')`,
    );
    // The run holds one trial at a time, so the first finishes before the second starts.
    const applied = await capture(scope);
    expect.assert(applied.sha256);
    await releaseCapturedTrial(
      suite.controller,
      scope,
      kubernetesProofRecord({
        identity: finished.identity,
        acknowledgement_sha256: applied.sha256,
        workspace_absent: true,
        observed_at: new Date().toISOString(),
      }),
    );
    await acknowledgeTrialReleaseReceipt(suite.controller, scope);
    const stuck = await claimTrialAttempt(suite.controller, {
      org_id: org,
      execution_id: scope.execution_id,
      trial_id: second.trial_id,
      attempt: 1,
      request_id: scope.request_id,
      controller_id: scope.controller_id,
    });
    expect.assert(stuck);
    const launch = {
      ...finished.launch,
      intent_id: randomUUID(),
      pod_name: 'trial-' + randomUUID().replaceAll('-', ''),
    };
    await pinTrialLaunch(suite.controller, stuck, kubernetesIntentRecord(launch));
    const identity = {
      ...finished.identity,
      name: launch.pod_name,
      uid: randomUUID(),
      disk_uid: randomUUID(),
    };
    const sandbox = kubernetesSandboxRecord(identity, launch.intent_id);
    await recordTrialSandbox(suite.controller, stuck, sandbox);
    await grantTrialStart(suite.controller, stuck, { identity: sandbox });
    await holdTrialFinalization(suite.controller, stuck, {
      proof: kubernetesProofRecord({
        identity,
        node_runtime_absent: true,
        observed_at: new Date().toISOString(),
      }),
    });
    // Its runtime ran in its own compute group, like the first trial's.
    const requested = controllerRequestedFactSchema.parse(
      JSON.parse(host.facts.get(join(finished.root, 'runtime-requested.json')) ?? '{}'),
    );
    const placementPath = (name: string) =>
      join(suite.config.CONTROLLER_STATE_DIRECTORY, 'compute', name, 'placement.json');
    const placement = computeAllocationSchema.parse(
      JSON.parse(host.facts.get(placementPath(String(requested.compute_name))) ?? '{}'),
    );
    const group = computeName(suite.config, stuck);
    host.facts.set(
      join(controllerAttemptDirectory(suite.config, stuck), 'runtime-requested.json'),
      JSON.stringify({ ...requested, scope: stuck, compute_name: group }),
    );
    const allocation = { ...placement, name: group };
    host.facts.set(placementPath(group), JSON.stringify(allocation));
    return { finished, stuck, applied, allocation };
  };

  const captureLoop = () => ({
    config: suite.config,
    pool: suite.controller,
    shutdown: new AbortController(),
    captureFailures: new Map<string, { count: number; since: number }>(),
    report: () => Promise.resolve(),
  });

  const attemptRow = async (scope: ControllerScope) =>
    (
      await suite.admin.execute(
        sql`SELECT status,retention_state,failure,checkpoint,released_at IS NOT NULL AS released FROM malm.attempts WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
      )
    ).rows[0];

  const executionStatus = async (execution: string) =>
    (await suite.admin.execute(sql`SELECT status FROM malm.executions WHERE id=${execution}`))
      .rows[0]?.['status'];

  /** Runs the parent report the way the controller does and returns the committed status. */
  const publishReport = async (scope: ControllerScope) => {
    const parent = {
      org_id: scope.org_id,
      evaluation_id: evaluation,
      execution_id: scope.execution_id,
      request_id: scope.request_id,
      controller_id: scope.controller_id,
      action_revision: 1,
    };
    await suite.admin.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(
        controllerExecutionActionSchema.parse({
          protocol: 'controller_execution_action_v1',
          scope: parent,
          phase: 'trials',
          state: 'finished',
          artifact_sha256: 'b'.repeat(64),
          resources,
          lease_expires_at: new Date(Date.now() + 120000).toISOString(),
        }),
      )}::jsonb WHERE execution_id=${scope.execution_id}`,
    );
    await claimControllerReport(suite.controller, parent);
    const page = await readControllerReportPage(suite.controller, parent);
    expect.assert(page);
    const encoded = canonicalJson(toJsonValue(page));
    const pageRef = {
      key: controllerReportKey(parent, encoded.hash, 'page'),
      sha256: encoded.hash,
      bytes: encoded.bytes.length,
    };
    await grantControllerReportTransfer(suite.controller, parent, {
      reference: pageRef,
      kind: 'page',
      nextOrdinal: 0,
      entries: 2,
    });
    await acknowledgeControllerReportPage(suite.controller, parent, pageRef);
    const html = '<html>fixture</html>';
    const summary = await readControllerReportSummary(suite.controller, parent);
    const manifest = controllerExecutionCheckpointSchema.parse({
      ...summary,
      inline_report_html: html,
      files: [
        { path: 'report.html', bytes: Buffer.byteLength(html), sha256: sha256(Buffer.from(html)) },
      ],
    });
    const body = canonicalJson(toJsonValue(manifest));
    const manifestRef = {
      key: controllerReportKey(parent, body.hash, 'manifest'),
      sha256: body.hash,
      bytes: body.bytes.length,
    };
    await grantControllerReportTransfer(suite.controller, parent, {
      reference: manifestRef,
      kind: 'manifest',
      nextOrdinal: 0,
      entries: 0,
    });
    await commitControllerReport(suite.controller, parent, { manifest, reference: manifestRef });
    return { page, summary };
  };

  test.each([
    { cancel: false, status: 'failed' },
    { cancel: true, status: 'cancelled' },
  ])(
    'the stuck trial ends $status, the run settles and its results and grades stay readable',
    async ({ cancel, status }) => {
      const { finished, stuck, applied, allocation } = await seedTwoTrials();
      if (cancel) {
        await suite.admin.execute(
          sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp(),status='stopping' WHERE id=${stuck.execution_id}`,
        );
      }

      // A transient failure is retried, never ending the trial on its own.
      const loop = captureLoop();
      const failing = () => Promise.reject(new Error(stuckCause));
      if (!cancel) {
        await expect(boundCaptureFailures(loop, stuck, failing)).rejects.toThrow(stuckCause);
        expect((await attemptRow(stuck))?.['status']).toBe('finalizing');
        // The failure budget is spent only by repeated failures over a long enough window.
        const directory = controllerAttemptDirectory(suite.config, stuck);
        loop.captureFailures.set(directory, { count: 9, since: Date.now() - 60_000 });
        await expect(boundCaptureFailures(loop, stuck, failing)).rejects.toThrow(stuckCause);
        expect((await attemptRow(stuck))?.['status']).toBe('finalizing');
        loop.captureFailures.set(directory, { count: 4, since: Date.now() - 31 * 60_000 });
      }
      expect(await boundCaptureFailures(loop, stuck, failing)).toBe(false);

      const row = await attemptRow(stuck);
      expect(row).toMatchObject({ status, retention_state: 'lost', released: true });
      expect(row?.['checkpoint']).toBeNull();
      const failure = controllerTrialExecutionFailureSchema.parse(row?.['failure']);
      expect(failure.scope).toStrictEqual(stuck);
      expect(failure.cause.code).toBe('TRIAL_CAPTURE_FAILED');
      expect(failure.cause.message).toContain(stuckCause);
      // Its compute group is released with the recorded failure as acknowledgement.
      expect(host.releaseCompute).toHaveBeenCalledWith(suite.config, suite.controller, {
        allocation,
        scopes: [stuck],
      });
      expect(
        host.facts.has(
          join(controllerAttemptDirectory(suite.config, stuck), 'capture-failed.json'),
        ),
      ).toBe(true);
      expect(await executionStatus(stuck.execution_id)).toBe('finalizing');

      const { page, summary } = await publishReport(stuck);
      expect(
        page.entries.map(({ trial_id, status, task_may_have_started, checkpoint }) => ({
          trial_id,
          status,
          task_may_have_started,
          checkpoint,
        })),
      ).toStrictEqual([
        {
          trial_id: finished.scope.trial_id,
          status: 'failed',
          task_may_have_started: true,
          checkpoint: applied.verified,
        },
        { trial_id: stuck.trial_id, status, task_may_have_started: true, checkpoint: null },
      ]);
      expect(summary.status).toBe('failed');
      expect(await executionStatus(stuck.execution_id)).toBe('failed');
      const result = await suite.admin.transaction((client) =>
        readControllerExecutionResultRow(client, org, evaluation, stuck.execution_id),
      );
      expect(result?.head.status).toBe('failed');

      // The finished trial's automatic grade, recorded under the run's own request, is listed.
      const gradeId = randomUUID();
      await suite.admin
        .execute(sql`INSERT INTO malm.trial_actions(org_id,execution_id,request_id,trial_id,attempt,kind,grade_id,native_checkpoint,state)
        VALUES (${org},${stuck.execution_id},${stuck.request_id},${finished.scope.trial_id},1,'review',${gradeId},${toJsonValue(applied.verified)}::jsonb,'failed')`);
      const grades = await suite.admin.transaction((client) =>
        readTrialGrades(
          client,
          org,
          evaluation,
          stuck.execution_id,
          finished.scope.trial_id,
          1,
          0,
          10,
        ),
      );
      expect(grades.items.map((item) => [item.grade_id, item.baseline_sha256])).toStrictEqual([
        [gradeId, null],
      ]);
    },
  );

  test('a schema violation ends a single trial at once and settles its run without a report', async () => {
    const { scope } = await seed();
    const invalid = () => Promise.resolve().then(() => trialCaptureStateSchema.parse({}));
    expect(await boundCaptureFailures(captureLoop(), scope, invalid)).toBe(false);
    const row = await attemptRow(scope);
    expect(row).toMatchObject({ status: 'failed', retention_state: 'lost', released: true });
    const failure = controllerTrialExecutionFailureSchema.parse(row?.['failure']);
    expect(failure.cause.code).toBe('TRIAL_CAPTURE_FAILED');
    expect(failure.cause.message).toContain(
      'could not be captured: protocol: Invalid input: expected "trial_capture_state_v1"; state:',
    );
    expect(await executionStatus(scope.execution_id)).toBe('failed');
  });

  test('a collector error recorded before publication ends the trial on its first failure', async () => {
    const { scope, root } = await seed();
    host.facts.set(
      join(root, 'compute-collection-failed.json'),
      JSON.stringify({ code: 'TRIAL_CHECKPOINT_INCOMPLETE', phase: 'trial' }),
    );
    const recorded = 'Compute capture failed during trial (TRIAL_CHECKPOINT_INCOMPLETE).';
    expect(
      await boundCaptureFailures(captureLoop(), scope, () => Promise.reject(new Error(recorded))),
    ).toBe(false);
    const failure = controllerTrialExecutionFailureSchema.parse(
      (await attemptRow(scope))?.['failure'],
    );
    expect(failure.cause.message).toBe(`The trial's evidence could not be captured: ${recorded}`);
  });
});
