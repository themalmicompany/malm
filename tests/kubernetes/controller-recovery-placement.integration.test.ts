<<<<<<< HEAD
import { beforeAll, describe, expect, test, vi } from 'vitest';
=======
import { describe, expect, onTestFinished, test, vi } from 'vitest';
>>>>>>> origin/codex/gh-300-retained-bound
// Registers the host mocks, so it loads before any controller module.
import { host } from './controller-capture.host.fixture.ts';
import type * as ComputeLifecycle from '../../apps/api/src/evals/executions/controller/runtime/compute-lifecycle.ts';
import { join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import type { Organization } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerExecutionCheckpointSchema,
  controllerTrialExecutionFailureSchema,
  evaluationRuntimeNode,
  sealTrialSelection,
  trialAt,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { openDatabase } from '../../apps/api/src/database/connection.ts';
import type { Database, Transaction } from '../../apps/api/src/database/connection.ts';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import { cancelExecution } from '../../apps/api/src/evals/executions/service.ts';
import { admitControllerRerun } from '../../apps/api/src/evals/executions/controller/actions/rerun.ts';
import { readExecutionTrial } from '../../apps/api/src/evals/executions/history/trials.ts';
import {
  readControllerExecutionCheckpoint,
  readControllerExecutionResultRow,
  readControllerResultPage,
} from '../../apps/api/src/evals/results/controller-execution.ts';
import { claimTrialAttempt } from '../../apps/api/src/evals/executions/controller/ownership.ts';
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
import { ControllerOperationError } from '../../apps/api/src/evals/executions/controller/diagnostics.ts';
import { controllerRuntimeLocation } from '../../apps/api/src/evals/executions/controller/runtime/paths.ts';
import { computeName } from '../../apps/api/src/evals/executions/controller/runtime/compute-placement.ts';
import { computeAllocationSchema } from '../../apps/api/src/evals/executions/controller/runtime/compute.schema.ts';
import { candidate as preparedCandidate } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { inlineSelection, preparedImageFixture } from './controller-ownership.fixture.ts';
import { useCaptureSuite } from './controller-capture.suite.fixture.ts';
import {
  artifact,
  bucket,
  evaluation,
  frozen,
  org,
  resources,
} from './controller-capture.constants.fixture.ts';

const observePlacement = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>());
vi.mock(
  '../../apps/api/src/evals/executions/controller/runtime/compute-placement.ts',
  async (original) => ({
    ...(await original<object>()),
    observeComputePlacement: observePlacement,
  }),
);

describe.skipIf(!dbUrl)('a trial whose compute pod was never placed (#300)', () => {
  const { suite } = useCaptureSuite();
  const actor = { kind: 'api-key' as const, id: 'fixture-key' };
  let api: Database;

  beforeAll(async () => {
    await suite.admin.execute(
      sql`ALTER ROLE malm_api LOGIN PASSWORD 'capture-integration-fixture'`,
    );
    const target = new URL(suite.url);
    target.username = 'malm_api';
    target.password = 'capture-integration-fixture';
    api = openDatabase(target.toString());
    suite.connections.push(api);
  });

  /** Runs work as the API does for the fixture organization's API key. */
  const asApi = <T>(
    work: (tx: Transaction, organization: Organization) => Promise<T>,
    write = false,
  ) => inOrganization(api, { actor, org_id: org }, work, write);

  /**
   * Journals the members' compute pod and disk as created but never placed, and returns the
   * placement the pod reaches once scheduled.
   */
  const journalUnplaced = (
    stuck: ControllerScope,
    members: ControllerScope[],
    runtimeGroup?: ControllerScope[],
  ) => {
    const { config } = suite;
    const grouped = runtimeGroup ? { runtime_group: runtimeGroup } : {};
    const name = computeName(config, stuck, runtimeGroup);
    for (const member of members) {
      const runtime = controllerRuntimeLocation(
        config.CONTROLLER_STATE_DIRECTORY,
        member,
        runtimeGroup,
      );
      host.facts.set(
        join(controllerAttemptDirectory(config, member), 'runtime-requested.json'),
        JSON.stringify({
          scope: member,
          unit: runtime.unit,
          artifact_sha256: artifact,
          runtime_directory: runtime.directory,
          placement_protocol: 'journal_before_create_v1',
          compute_name: name,
          ...grouped,
        }),
      );
    }
    const compute = join(config.CONTROLLER_STATE_DIRECTORY, 'compute', name);
    const identity = { namespace: 'malm-trials', name, intent_id: randomUUID() };
    host.facts.set(
      join(compute, 'placement-intent.json'),
      JSON.stringify({
        ...identity,
        scope: stuck,
        ...grouped,
        image: config.CONTROLLER_COMPUTE_IMAGE,
        disk_mib: 1024,
        artifact_sha256: artifact,
      }),
    );
    const [podUid, claimUid] = [randomUUID(), randomUUID()];
    host.facts.set(join(compute, 'pod-created.json'), JSON.stringify({ ...identity, uid: podUid }));
    host.facts.set(
      join(compute, 'pvc-created.json'),
      JSON.stringify({ ...identity, uid: claimUid }),
    );
    return computeAllocationSchema.parse({
      ...identity,
      image: config.CONTROLLER_COMPUTE_IMAGE,
      placement: {
        pod_uid: podUid,
        claim_uid: claimUid,
        volume_uid: randomUUID(),
        volume_name: 'pv-fixture',
        node_name: 'node-a',
        node_uid: randomUUID(),
        artifact_sha256: artifact,
      },
    });
  };

  /**
   * Two claimed, unstarted trials; the second, or with `group` both sharing one pod, has a
   * placement intent and no placement. `placed` is the placement its pod reaches once scheduled.
   */
  const seedUnplaced = async ({ group = false } = {}) => {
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
      sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,created_by_kind,created_by_id,materialized_count,is_materialized) VALUES (${execution},${org},${evaluation},${toJsonValue(frozen)}::jsonb,${toJsonValue({ key: 'inputs/fixture', sha256: 'a'.repeat(64), bytes: 100, revision: 1 })}::jsonb,${toJsonValue({ manifest: selection, trials: inlineSelection(execution, frozen, selection) })}::jsonb,'running',${request},'api-key','fixture-key',2,true)`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256) VALUES (${request},${execution},${org},'submit',${toJsonValue(work)}::jsonb,${toJsonValue({ ...resources, concurrency: 2 })}::jsonb,${'a'.repeat(64)})`,
    );
    await admin.execute(
      sql`INSERT INTO malm.execution_states(execution_id,org_id,preparation,prepared_image) VALUES (${execution},${org},${toJsonValue(preparedCandidate)}::jsonb,${toJsonValue(preparedImageFixture)}::jsonb)`,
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
    const placed = group ? journalUnplaced(stuck, scopes, scopes) : journalUnplaced(stuck, [stuck]);
    return { launched, stuck, placed };
  };

  /** Stops and releases with real proofs, through the real group release. */
  const useRealCompute = async () => {
    const lifecycle = await vi.importActual<typeof ComputeLifecycle>(
      '../../apps/api/src/evals/executions/controller/runtime/compute-lifecycle.ts',
    );
    host.releaseCompute.mockImplementation(lifecycle.releaseSettledComputeGroup);
    host.kubernetesControl.mockImplementation((_config, request) =>
      Promise.resolve(
        request['operation'] === 'release'
          ? {
              identity: request['identity'],
              acknowledgement_sha256: request['acknowledgement_sha256'],
              workspace_absent: true,
              observed_at: new Date().toISOString(),
            }
          : {
              identity: request['identity'],
              node_runtime_absent: true,
              observed_at: new Date().toISOString(),
            },
      ),
    );
  };

  const operations = () =>
    host.kubernetesControl.mock.calls.map(([, request]) => request['operation']);

  const failedCompute = (scope: ControllerScope) =>
    host.facts.get(join(controllerAttemptDirectory(suite.config, scope), 'capture-failed.json'));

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
    await suite.store.putJson({ bucket, key: pageRef.key }, parseJson(encoded.bytes.toString()));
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
    await suite.store.putJson({ bucket, key: manifestRef.key }, parseJson(body.bytes.toString()));
    await commitControllerReport(suite.controller, parent, { manifest, reference: manifestRef });
    return summary;
  };

  test.each([
    { cancel: false, status: 'failed' },
    { cancel: true, status: 'cancelled' },
  ])(
    'the unplaced trial ends $status, and the settled run serves results, download and a rerun of it (#207)',
    async ({ cancel, status }) => {
      // The pod was deleted by hand, so its placement can never be observed.
      observePlacement.mockRejectedValue(
        new Error('Error from server (NotFound): pods "runtime" not found'),
      );
      const { launched, stuck } = await seedUnplaced();
      if (cancel) {
        const stopping = await asApi(
          (tx, organization) =>
            cancelExecution(tx, organization, actor, {
              params: { orgId: org, evaluationId: evaluation, executionId: stuck.execution_id },
            }),
          true,
        );
        expect(stopping.status).toBe('stopping');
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

      // Results and download read the parent checkpoint, its report and its result pages.
      const settled = await asApi(async (tx) => {
        const parent = await readControllerExecutionResultRow(
          tx,
          org,
          evaluation,
          stuck.execution_id,
        );
        expect.assert(parent);
        const signal = AbortSignal.timeout(10_000);
        return {
          baseline: parent.ref.sha256,
          checkpoint: await readControllerExecutionCheckpoint(suite.store, bucket, parent, signal),
          page: await readControllerResultPage(suite.store, bucket, parent, undefined, signal),
          // `rerun --trial --dry-run` requires the selected trial to be settled and released.
          trial: await readExecutionTrial(tx, org, evaluation, stuck.execution_id, stuck.trial_id),
        };
      });
      expect(settled.checkpoint).toMatchObject({ status, files: [{ path: 'report.html' }] });
      expect(
        settled.page?.entries.map((entry) => ({ trial_id: entry.trial_id, status: entry.status })),
      ).toStrictEqual([
        { trial_id: launched.trial_id, status },
        { trial_id: stuck.trial_id, status },
      ]);
      expect(settled.trial).toMatchObject({
        trial_id: stuck.trial_id,
        attempt: 1,
        status,
        is_retained: false,
      });

      // The stuck trial is rerun on its own against the settled checkpoint.
      const request = randomUUID();
      const rerun = await asApi((tx) =>
        admitControllerRerun(
          tx,
          org,
          evaluation,
          stuck.execution_id,
          {
            request_id: request,
            expected_revision: 1,
            baseline_sha256: settled.baseline,
            trials: [{ trial_id: stuck.trial_id, attempt: 1 }],
          },
          'e'.repeat(64),
          actor,
        ),
      );
      expect(rerun.work_request).toMatchObject({ request_id: request, action: 'rerun' });
    },
  );

  test('a group member that ends unplaced lets its sibling release the pod once it is placed', async () => {
    await useRealCompute();
    // The shared pod is still pending.
    observePlacement.mockResolvedValue(null);
    const { launched: first, stuck: second, placed } = await seedUnplaced({ group: true });
    const loop = recoveryLoop();
    loop.captureFailures.set(controllerAttemptDirectory(suite.config, first), {
      count: 4,
      since: Date.now() - 31 * 60_000,
    });
    await recover(loop, 4);
    expect(await attemptRow(first)).toMatchObject({ status: 'failed', released: true });
    expect(await attemptRow(second)).toMatchObject({ released: false });
    expect(failedCompute(first)).toBeDefined();

    // The pod is scheduled later; the sibling adopts, stops and releases it.
    observePlacement.mockResolvedValue(placed);
    await recover(loop, 4);
    expect(await attemptRow(second)).toMatchObject({ released: true });
    expect(operations()).toStrictEqual(['stop', 'release']);
    // No task started, so the run settles without a report.
    expect(await executionStatus(second.execution_id)).toBe('failed');
  });

  test('a started trial whose recovery fails on a cancelled run keeps retrying', async () => {
    observePlacement.mockRejectedValue(
      new Error('Error from server (NotFound): pods "runtime" not found'),
    );
    const { stuck } = await seedUnplaced();
    // Leave no pending recovery for the next case's controller passes.
    onTestFinished(async () => {
      await suite.admin.execute(
        sql`UPDATE malm.attempts SET released_at=clock_timestamp() WHERE execution_id=${stuck.execution_id}`,
      );
    });
    await suite.admin.execute(
      sql`UPDATE malm.attempts SET may_have_started=true WHERE execution_id=${stuck.execution_id} AND trial_id=${stuck.trial_id}`,
    );
    await suite.admin.execute(
      sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp(),status='stopping' WHERE id=${stuck.execution_id}`,
    );
    const loop = recoveryLoop();
    const report = vi.fn<ControllerLoop['report']>(() => Promise.resolve());
    loop.report = report;
    await recover(loop, 4);

    expect(await attemptRow(stuck)).toMatchObject({ released: false });
    expect(failedCompute(stuck)).toBeUndefined();
    expect(
      report.mock.calls
        .filter(([, scope]) => scope?.trial_id === stuck.trial_id)
        .map(([error]) => (error instanceof ControllerOperationError ? error.code : null)),
    ).toContain('COMPUTE_PLACEMENT_INCOMPLETE');
  });

  test('a cancelled run retries a transient recovery failure and still releases the pod', async () => {
    await useRealCompute();
    const { stuck, placed } = await seedUnplaced();
    observePlacement.mockResolvedValue(placed);
    host.kubernetesControl.mockRejectedValueOnce(new Error('connection reset by peer'));
    await suite.admin.execute(
      sql`UPDATE malm.executions SET cancel_requested_at=clock_timestamp(),status='stopping' WHERE id=${stuck.execution_id}`,
    );
    await recover(recoveryLoop(), 4);

    const row = await attemptRow(stuck);
    expect(row).toMatchObject({ released: true });
    expect(row?.['failure']).not.toMatchObject({ cause: { code: 'TRIAL_RECOVERY_FAILED' } });
    expect(operations()).toStrictEqual(['stop', 'stop', 'release']);
  });
});
