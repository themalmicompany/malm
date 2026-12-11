import { describe, expect, test, vi } from 'vitest';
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
  evaluationRuntimeNode,
  sealTrialSelection,
  trialAt,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { claimTrialAttempt } from '../../apps/api/src/evals/executions/controller/ownership.ts';
import { controllerKubectl } from '../../apps/api/src/evals/executions/controller/control.ts';
import { resumePendingRecoveries } from '../../apps/api/src/evals/executions/controller/trial-finalize.ts';
import type { ControllerLoop } from '../../apps/api/src/evals/executions/controller/loop-state.ts';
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
import { controllerRuntimeLocation } from '../../apps/api/src/evals/executions/controller/runtime/paths.ts';
import { computeName } from '../../apps/api/src/evals/executions/controller/runtime/compute-placement.ts';
import { candidate as preparedCandidate } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { useCaptureSuite } from './controller-capture.suite.fixture.ts';
import {
  artifact,
  evaluation,
  frozen,
  org,
  resources,
} from './controller-capture.constants.fixture.ts';

describe.skipIf(!dbUrl)('a trial whose compute pod was never placed (#300)', () => {
  const { suite } = useCaptureSuite();

  /** Two claimed, unstarted trials; the second has a placement intent and no placement. */
  const seedUnplaced = async () => {
    const { admin, controller, config } = suite;
    const execution = randomUUID();
    const request = randomUUID();
    const trials = [trialAt(execution, frozen, 0), trialAt(execution, frozen, 1)];
    const selection = sealTrialSelection(
      frozen,
      trials.map((trial) => trial.trial_id),
    );
    const work = {
      action: 'execute',
      action_revision: 1,
      request_id: request,
      request_hash: 'a'.repeat(64),
      state: 'queued',
      requested_by: { kind: 'api-key', id: 'fixture-key' },
      requested_at: new Date().toISOString(),
    };
    await admin.execute(
      sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,created_by_kind,created_by_id,materialized_count,is_materialized) VALUES (${execution},${org},${evaluation},${toJsonValue(frozen)}::jsonb,${toJsonValue({ key: 'inputs/fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,${toJsonValue({ manifest: selection, trials: [] })}::jsonb,'running',${request},'api-key','fixture-key',2,true)`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${request},${execution},${org},'submit',${toJsonValue(work)}::jsonb,${toJsonValue({ ...resources, concurrency: 2 })}::jsonb,${'a'.repeat(64)})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_states(execution_id,org_id,preparation) VALUES (${execution},${org},${toJsonValue(preparedCandidate)}::jsonb)`,
    );
    const scopes: ControllerScope[] = [];
    for (const trial of trials) {
      await admin.execute(
        sql`INSERT INTO malm.attempts(org_id,execution_id,trial_id,attempt,request_id,request_sha256,scenario_index,agent_index,repetition,status) VALUES (${org},${execution},${trial.trial_id},1,${request},${'a'.repeat(64)},0,0,${trial.repetition},'queued')`,
      );
      const scope = await claimTrialAttempt(controller, {
        org_id: org,
        execution_id: execution,
        trial_id: trial.trial_id,
        attempt: 1,
        request_id: request,
        controller_id: config.CONTROLLER_ID,
      });
      expect.assert(scope);
      scopes.push(scope);
    }
    const [launched, stuck] = scopes;
    expect.assert(launched && stuck);
    // The stuck trial's launch created its compute pod and disk, then stopped waiting for them.
    const name = computeName(config, stuck);
    const runtime = controllerRuntimeLocation(config.CONTROLLER_STATE_DIRECTORY, stuck);
    host.facts.set(
      join(controllerAttemptDirectory(config, stuck), 'runtime-requested.json'),
      JSON.stringify({
        scope: stuck,
        unit: runtime.unit,
        artifact_sha256: artifact,
        runtime_directory: runtime.directory,
        placement_protocol: 'journal_before_create_v1',
        compute_name: name,
      }),
    );
    const compute = join(config.CONTROLLER_STATE_DIRECTORY, 'compute', name);
    const identity = { namespace: 'malm-trials', name, intent_id: randomUUID() };
    host.facts.set(
      join(compute, 'placement-intent.json'),
      JSON.stringify({
        ...identity,
        scope: stuck,
        image: config.CONTROLLER_COMPUTE_IMAGE,
        disk_mib: 1024,
        artifact_sha256: artifact,
      }),
    );
    for (const kind of ['pod', 'pvc']) {
      host.facts.set(
        join(compute, `${kind}-created.json`),
        JSON.stringify({ ...identity, uid: randomUUID() }),
      );
    }
    return { launched, stuck };
  };

  const recoveryLoop = (): ControllerLoop => ({
    config: suite.config,
    pool: suite.controller,
    store: suite.store,
    shutdown: new AbortController(),
    runtimeManifest: { node: evaluationRuntimeNode, files: {} },
    retryAfter: new Map(),
    automaticReviewFailures: new Map(),
    captureFailures: new Map(),
    active: new Map(),
    control: new Map(),
    scopes: new Map(),
    activeTrials: 0,
    parentActions: new Map(),
    parentJobs: new Map(),
    parentRecoveryAfter: undefined,
    recoveryAfter: undefined,
    replacedReleasesSettled: false,
    waitingForHeadroom: false,
    capacityWaitOn: undefined,
    counts: [],
    analysisOldestWaitingSeconds: 0,
    observedAt: 0,
    countRetryAt: 0,
    countsHealthy: false,
    countJob: undefined,
    running: () => true,
    report: () => Promise.resolve(),
  });

  /** Runs recovery passes the way the controller loop does, retrying failed jobs at once. */
  const recover = async (loop: ControllerLoop, passes: number) => {
    for (let pass = 0; pass < passes; pass++) {
      await resumePendingRecoveries(loop);
      await Promise.all(loop.control.values());
      loop.retryAfter.clear();
    }
  };

  const attemptRow = async (scope: ControllerScope) =>
    (
      await suite.admin.execute(
        sql`SELECT status,retention_state,failure,released_at IS NOT NULL AS released FROM malm.attempts WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
      )
    ).rows[0];

  const executionStatus = async (execution: string) =>
    (await suite.admin.execute(sql`SELECT status FROM malm.executions WHERE id=${execution}`))
      .rows[0]?.['status'];

  /** Runs the parent report the way the controller does and returns its committed summary. */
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
    return summary;
  };

  test.each([
    { cancel: false, status: 'failed' },
    { cancel: true, status: 'cancelled' },
  ])(
    'the unplaced trial ends $status with its cause and the run settles through its report',
    async ({ cancel, status }) => {
      // The pod was deleted by hand, so its placement can never be observed.
      vi.mocked(controllerKubectl).mockRejectedValue(
        new Error('Error from server (NotFound): pods "runtime" not found'),
      );
      const { launched, stuck } = await seedUnplaced();
      if (cancel) {
        await suite.admin.execute(
          sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp(),status='stopping' WHERE id=${stuck.execution_id}`,
        );
      }
      const loop = recoveryLoop();
      await recover(loop, 4);
      expect(await attemptRow(launched)).toMatchObject({ status, released: true });
      if (!cancel) {
        // A failure is retried, never ending the trial before its budget is spent.
        expect(await attemptRow(stuck)).toMatchObject({ released: false });
        loop.captureFailures.set(controllerAttemptDirectory(suite.config, stuck), {
          count: 4,
          since: Date.now() - 31 * 60_000,
        });
        await recover(loop, 2);
      }

      const row = await attemptRow(stuck);
      expect(row).toMatchObject({ status, retention_state: 'lost', released: true });
      const failure = controllerTrialExecutionFailureSchema.parse(row?.['failure']);
      expect(failure).toStrictEqual({
        protocol: 'trial_execution_failed_v1',
        scope: stuck,
        cause: {
          code: 'TRIAL_RECOVERY_FAILED',
          message:
            'The controller could not recover the trial: Compute placement is incomplete and its pod is not placed; retain its original pod and workspace.',
          next: 'Rerun this trial with malm execution rerun --trial.',
        },
      });
      expect(await executionStatus(stuck.execution_id)).toBe('finalizing');
      expect((await publishReport(stuck)).status).toBe(status);
      expect(await executionStatus(stuck.execution_id)).toBe(status);
    },
  );
});
