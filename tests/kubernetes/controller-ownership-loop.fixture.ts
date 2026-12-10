import { evaluationRuntimeNode } from '@malm/eval-contracts';
import { createObjectStore } from '@malm/object-storage';
import { executionControllerConfigSchema } from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import type { ControllerLoop } from '../../apps/api/src/evals/executions/controller/loop-state.ts';
import { controller, url } from './controller-ownership.fixture.ts';

/** The controller loop a review runs in, over the real database. */
export const reviewLoop = (scope: { controller_id: string }, report: ControllerLoop['report']) => {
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
  return loop;
};
