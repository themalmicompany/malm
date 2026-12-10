import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { sql } from 'drizzle-orm';
import { ApiError, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerSavedReviewerSchema,
  sealTrialSelection,
  evaluationRuntimeNode,
  kubernetesReviewerResources,
} from '@malm/eval-contracts';
import { createObjectStore } from '@malm/object-storage';
import { config as evalConfig } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  claimAutomaticJudge,
  pendingAutomaticJudges,
} from '../../apps/api/src/evals/executions/controller/actions/automatic-judge.ts';
import { claimControllerReport } from '../../apps/api/src/evals/executions/controller/actions/report.ts';
import { grantControllerSavedGrade } from '../../apps/api/src/evals/executions/controller/actions/saved-grade.ts';
import {
  grantControllerReviewerLaunch,
  markControllerReviewerUncertain,
  pinControllerReviewer,
  recordControllerReviewerPod,
  requestControllerReviewerPlacement,
} from '../../apps/api/src/evals/executions/controller/actions/reviewer.ts';
import { executionControllerConfigSchema } from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import type { kubernetesControl } from '../../apps/api/src/evals/executions/controller/control.ts';
import type { ControllerLoop } from '../../apps/api/src/evals/executions/controller/loop-state.ts';
import { launchParentAction } from '../../apps/api/src/evals/executions/controller/parent-jobs.ts';
import { automaticReviewKey } from '../../apps/api/src/evals/executions/controller/reviews.ts';
import {
  useControllerDatabase,
  url,
  evaluation,
  admin,
  controller,
  seed,
  enqueueAutomaticReview,
  trialId,
  resources,
} from './controller-ownership.fixture.ts';

/** Replace only the sealed runtime, kube control child and host proof; PostgreSQL stays real. */
const host = vi.hoisted(() => ({
  kube: vi.fn<typeof kubernetesControl>(),
  attempt: vi.fn(),
  pinnedRuntime: vi.fn(),
  retained: false,
}));
vi.mock(import('../../apps/api/src/evals/executions/controller/release.ts'), async (original) => ({
  ...(await original()),
  pinnedControllerRuntime: host.pinnedRuntime,
}));
vi.mock(import('../../apps/api/src/evals/executions/controller/control.ts'), async (original) => ({
  ...(await original()),
  kubernetesControl: host.kube,
}));
vi.mock(
  import('../../apps/api/src/evals/executions/controller/runtime/child-pod.ts'),
  async (original) => {
    const real = await original();
    return {
      ...real,
      // A retained child can never be proven stopped, as the real proof refuses it. Its journal
      // is root-owned, so the fixture marks it here instead of on disk.
      childRetained: () => Promise.resolve(host.retained),
      childHostProof: (_config: unknown, unit: string) => {
        if (host.retained) {
          return Promise.reject(
            new real.ChildPodError('CHILD_POD_RETAINED', 'Child pod was retained.'),
          );
        }
        return Promise.resolve({
          kind: 'pod',
          protocol: 'controller_child_pod_v1',
          unit,
          pods: [],
          node_runtime_absent: true,
          workspace_absent: true,
          observed_at: new Date().toISOString(),
        });
      },
    };
  },
);
vi.mock(
  import('../../apps/api/src/evals/executions/controller/saved/main.ts'),
  async (original) => ({
    ...(await original()),
    runControllerSaved: host.attempt,
  }),
);

/** A claimed automatic review whose reviewer launched, then failed: state unknown, no output. */
const launchedReview = async () => {
  const trial = await seed(randomUUID(), 'kubernetes_v1');
  const scope = {
    org_id: trial.org_id,
    evaluation_id: evaluation,
    execution_id: trial.execution_id,
    request_id: trial.request_id,
    controller_id: trial.controller_id,
    action_revision: 1,
  };
  const checkpoint = { key: 'fixture/capture.json', bytes: 256, sha256: 'e'.repeat(64) };
  const capture = {
    protocol: 'trial_capture_state_v1',
    release_receipt_pending: false,
    verified: checkpoint,
    manifest: {
      redaction_checked: true,
      attempts: [{ judge_state: { path: 'judge/state.json', sha256: 'f'.repeat(64) } }],
    },
  };
  await admin.execute(sql`UPDATE malm.executions SET status='running',
  config=jsonb_set(config,'{scenarios,0,expectations}','[{"id":"outcome","text":"Check the task result."}]'::jsonb)
  WHERE id=${scope.execution_id}`);
  await admin.execute(sql`UPDATE malm.attempts SET status='completed',released_at=clock_timestamp(),
  retention_state='released',controller_id=${scope.controller_id},controller_epoch=1,
  lease_expires_at=clock_timestamp(),checkpoint=${toJsonValue(checkpoint)}::jsonb,
  capture=${toJsonValue(capture)}::jsonb WHERE execution_id=${scope.execution_id}`);
  await enqueueAutomaticReview(scope, { trial_id: trial.trial_id, attempt: trial.attempt });
  const action = await claimAutomaticJudge(
    controller,
    { scope, trial: trial.trial_id },
    { artifact: 'a'.repeat(64), admitting: true },
  );
  expect.assert(action);
  const [row] = (
    await admin.execute(sql`SELECT grade_id FROM malm.trial_actions
    WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
  ).rows;
  const gradeId = String(row?.['grade_id']);
  const intentId = randomUUID();
  const image = 'fixture@sha256:' + 'f'.repeat(64);
  const reviewer = controllerSavedReviewerSchema.parse({
    protocol: 'controller_saved_reviewer_v1',
    operation: {
      protocol: 'controller_kubernetes_v1',
      operation: 'place',
      directory: '/fixture/control',
      context_id: gradeId,
      scope: {
        org_id: scope.org_id,
        execution_id: scope.execution_id,
        request_id: scope.request_id,
        controller_id: scope.controller_id,
        controller_epoch: scope.action_revision,
        trial_id: trial.trial_id,
        attempt: trial.attempt,
      },
      intent_id: intentId,
      environment: {
        kubeconfig: '/fixture/kubeconfig',
        namespace: 'malm-rehearsal',
        purpose: 'reviewer',
        controller_managed: true,
        image,
        disk_mib: 1024,
        resources: kubernetesReviewerResources,
        allow_fixture: true,
      },
    },
    intent: {
      protocol: 'kubernetes_attempt_v1',
      intent_id: intentId,
      pod_name: 'trial-' + gradeId.replaceAll('-', ''),
      namespace: 'malm-rehearsal',
      image,
      artifact_sha256: 'f'.repeat(64),
      pod_spec_sha256: 'e'.repeat(64),
      created_at: new Date().toISOString(),
    },
    identity: null,
    placement_requested: false,
    launch_requested: false,
    stop_proof: null,
    release_proof: null,
  });
  await pinControllerReviewer(controller, { scope, trial: trial.trial_id }, reviewer);
  await grantControllerSavedGrade(controller, { scope, trial: trial.trial_id }, 'b'.repeat(64));
  await requestControllerReviewerPlacement(controller, scope, trial.trial_id);
  const identity = {
    namespace: 'malm-rehearsal',
    name: reviewer.intent.pod_name,
    uid: randomUUID(),
    disk_uid: randomUUID(),
    node_name: 'malm-k3s-a',
    node_uid: randomUUID(),
    volume_uid: randomUUID(),
  };
  await recordControllerReviewerPod(controller, { scope, trial: trial.trial_id }, identity);
  await grantControllerReviewerLaunch(controller, scope, trial.trial_id);
  await markControllerReviewerUncertain(controller, scope, trial.trial_id);
  return { scope, trial, action, identity };
};

describe.skipIf(!dbUrl)(
  'controller ownership on actual isolated PostgreSQL: exhausted review',
  () => {
    useControllerDatabase();

    // REVIEW_RECOVERY_REQUIRED is what a launched reviewer that left no output raises.
    test.each([
      { name: 'an export failure', failure: new Error('Reviewer output export failed.') },
      {
        name: 'a reviewer that left no output',
        failure: new ApiError(409, 'REVIEW_RECOVERY_REQUIRED', 'Reviewer output is uncertain.'),
        code: 'REVIEW_RECOVERY_REQUIRED',
      },
      {
        name: 'a retained child',
        failure: new Error('Child output export failed; retain the original pod.'),
        retained: true,
      },
    ])(
      'an automatic review out of attempts after $name ends failed once',
      async ({ failure, code = null, retained = false }) => {
        vi.clearAllMocks();
        const { scope, trial, action, identity } = await launchedReview();
        const config = executionControllerConfigSchema.parse({
          CONTROLLER_STATE_DIRECTORY: '/fixture/state',
          CONTROLLER_ID: scope.controller_id,
          CONTROLLER_DATABASE_URL: url,
          CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
          CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
          CONTROLLER_COMPUTE_IMAGE: 'registry.example/malm/eval/compute@sha256:' + 'c'.repeat(64),
          CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443"]',
          CONTROLLER_PYTHON: '/usr/bin/python3',
          CONTROLLER_KUBECONFIG: '/fixture/kubeconfig',
          CONTROLLER_CHILD_KUBECONFIG: '/fixture/child-kubeconfig',
          CONTROLLER_CHILD_HOME: '/fixture/home',
          CONTROLLER_REHEARSAL: '1',
          CONTROLLER_REHEARSAL_INPUTS: '/fixture/inputs',
          CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
          CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
          CONTROLLER_ADMISSION_ENABLED: '0',
          S3_ENDPOINT: 'http://127.0.0.1:8333',
          S3_REGION: 'test',
          S3_BUCKET: 'test',
          S3_ACCESS_KEY_ID: 'fixture-access-key',
          S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
        });
        host.retained = retained;
        host.pinnedRuntime.mockResolvedValue({ runtime: config });
        host.attempt.mockRejectedValue(failure);
        host.kube.mockImplementation((_config, request) =>
          Promise.resolve(
            request.operation === 'stop'
              ? { identity, node_runtime_absent: true, observed_at: new Date().toISOString() }
              : { workspace_absent: true },
          ),
        );
        const report = vi.fn<ControllerLoop['report']>();
        const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        onTestFinished(() => {
          logged.mockRestore();
        });
        const loop: ControllerLoop = {
          config,
          pool: controller,
          store: createObjectStore({
            endpoint: config.S3_ENDPOINT,
            region: config.S3_REGION,
            accessKeyId: config.S3_ACCESS_KEY_ID,
            secretAccessKey: config.S3_SECRET_ACCESS_KEY,
          }),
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
          report,
        };
        const key = automaticReviewKey(scope.execution_id, trial.trial_id);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await launchParentAction(loop, action, []);
          await loop.parentJobs.get(key);
          // Each attempt retries promptly instead of holding the execution for an hour.
          expect(loop.retryAfter.get(key)).toBeLessThanOrEqual(Date.now() + 10000);
        }

        expect(
          report.mock.calls.map(([error]) => (error instanceof ApiError ? error.code : null)),
        ).toStrictEqual([code, code, code]);
        expect(host.kube.mock.calls.map(([, request]) => request.operation)).toStrictEqual([
          'stop',
          'discard-unstarted',
        ]);
        const exhausted = logged.mock.calls.filter(([line]) =>
          String(line).includes('CONTROLLER_REVIEW_ATTEMPTS_EXHAUSTED'),
        );
        expect(exhausted).toHaveLength(1);
        const [stored] = (
          await admin.execute(sql`SELECT state,automatic_action,reviewer->'release_proof'->>'workspace_absent' AS released
      FROM malm.trial_actions WHERE execution_id=${scope.execution_id} AND trial_id=${trial.trial_id}`)
        ).rows;
        expect(stored).toStrictEqual({ state: 'failed', automatic_action: null, released: 'true' });
        expect(await pendingAutomaticJudges(controller, scope.controller_id)).toStrictEqual([]);

        // With the review closed, the finished execution's report can be claimed.
        const finished = controllerExecutionActionSchema.parse({
          protocol: 'controller_execution_action_v1',
          scope,
          phase: 'trials',
          state: 'finished',
          artifact_sha256: 'b'.repeat(64),
          resources,
          lease_expires_at: new Date(Date.now() + 120000).toISOString(),
        });
        const selection = sealTrialSelection({ ...evalConfig, evaluation_id: evaluation }, [
          trialId,
        ]);
        await admin.execute(
          sql`UPDATE malm.executions SET status='finalizing',selection=jsonb_set(selection,'{manifest}',${toJsonValue(selection)}::jsonb),materialized_count=1,is_materialized=true WHERE id=${scope.execution_id}`,
        );
        await admin.execute(
          sql`UPDATE malm.execution_states SET action=${toJsonValue(finished)}::jsonb WHERE execution_id=${scope.execution_id}`,
        );
        expect(await claimControllerReport(controller, scope)).toMatchObject({
          phase: 'report',
          state: 'claimed',
        });
      },
    );
  },
);
