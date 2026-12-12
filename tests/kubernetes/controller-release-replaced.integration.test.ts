import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { toJsonValue } from '@malm/contracts';
import { evaluationRuntimeNode } from '@malm/eval-contracts';
import { createObjectStore } from '@malm/object-storage';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import type * as Control from '../../apps/api/src/evals/executions/controller/control.ts';
import type * as Capacity from '../../apps/api/src/evals/executions/controller/runtime/capacity.ts';
import { withDatabaseSession } from '../../apps/api/src/database/connection.ts';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import { readExecution } from '../../apps/api/src/evals/executions/service.ts';
import { executionControllerConfigSchema } from '../../apps/api/src/evals/executions/controller/config.schema.ts';
import type { ControllerLoop } from '../../apps/api/src/evals/executions/controller/loop-state.ts';
import { coordinateController } from '../../apps/api/src/evals/executions/controller/loop.ts';
import { controllerAttemptDirectory } from '../../apps/api/src/evals/executions/controller/runtime.ts';
import { controllerRuntimeLocation } from '../../apps/api/src/evals/executions/controller/runtime/paths.ts';
import {
  kubernetesIntentRecord,
  kubernetesSandboxRecord,
} from '../../apps/api/src/evals/executions/controller/sandbox/kubernetes.ts';
import {
  admin,
  api,
  controller,
  evaluation,
  intent,
  org,
  own,
  resources,
  useControllerDatabase,
} from './controller-ownership.fixture.ts';

const host = vi.hoisted(() => ({
  kube: vi.fn<(config: unknown, request: Record<string, unknown>) => Promise<unknown>>(),
  // Live objects by `<kind>/<namespace>/<name>`.
  cluster: new Map<string, { uid: string; labels: Record<string, string> }>(),
}));

vi.mock('../../apps/api/src/evals/executions/controller/control.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof Control>()),
  kubernetesControl: host.kube,
  controllerKubectl: (_config: unknown, args: string[]) => {
    const [, namespace, , kind, name] = args;
    const live = host.cluster.get(`${String(kind)}/${String(namespace)}/${String(name)}`);
    return Promise.resolve({
      stdout: live ? JSON.stringify({ metadata: { uid: live.uid, labels: live.labels } }) : '',
      stderr: '',
    });
  },
  watchTrialPlacements: () => ({ closed: Promise.resolve(), wait: () => Promise.resolve() }),
}));

// Facts are root-owned on a controller host; this suite runs unprivileged, so only the owner check is skipped.
vi.mock('../../apps/api/src/evals/executions/controller/state.ts', () => {
  const read = async (path: string, schema: { parse: (value: unknown) => unknown }) =>
    schema.parse(JSON.parse(await readFile(path, 'utf8')));
  return {
    readControllerFact: read,
    optionalControllerFact: (path: string, schema: { parse: (value: unknown) => unknown }) =>
      access(path).then(
        () => read(path, schema),
        () => null,
      ),
    saveControllerFact: async (path: string, value: object) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(value));
    },
  };
});
// Host memory and disk headroom come from Linux /proc; this host always has room.
vi.mock(
  '../../apps/api/src/evals/executions/controller/runtime/capacity.ts',
  async (importOriginal) => ({
    ...(await importOriginal<typeof Capacity>()),
    controllerHasHeadroom: () => Promise.resolve(true),
  }),
);

const oldRelease = 'b'.repeat(64);
const cause = {
  code: 'CONTROLLER_RELEASE_REPLACED',
  message:
    'The server was upgraded while this execution ran, so the new controller stopped its work, deleted its pods and disks and ended it.',
  next: 'Run the evaluation again.',
};

/** A trial launched by the old release: its records, its live pod and its live disk. */
const strandedTrial = async (state: string, release: string) => {
  const scope = await own();
  const config = executionControllerConfigSchema.parse({
    CONTROLLER_STATE_DIRECTORY: state,
    CONTROLLER_ID: scope.controller_id,
    CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture@127.0.0.1/malm',
    // Only the new release is installed; the old one sits beside it and is gone.
    CONTROLLER_RUNTIME_DIRECTORY: join(release, 'a'.repeat(64)),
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
  const action = {
    protocol: 'controller_execution_action_v1',
    scope: {
      org_id: org,
      evaluation_id: evaluation,
      execution_id: scope.execution_id,
      request_id: scope.request_id,
      controller_id: scope.controller_id,
      action_revision: 1,
    },
    phase: 'trials',
    state: 'finished',
    artifact_sha256: oldRelease,
    resources,
    lease_expires_at: new Date(Date.now() + 120000).toISOString(),
  };
  const launch = { ...intent(), artifact_sha256: oldRelease };
  const identity = {
    namespace: launch.namespace,
    name: launch.pod_name,
    uid: '70000000-0000-4000-8000-000000000001',
    disk_uid: '70000000-0000-4000-8000-000000000002',
    volume_uid: '70000000-0000-4000-8000-000000000003',
    volume_name: 'pvc-70000000',
    node_name: 'node-a',
    node_uid: '70000000-0000-4000-8000-000000000004',
  };
  await admin.execute(
    sql`UPDATE malm.executions SET status='running' WHERE id=${scope.execution_id}`,
  );
  await admin.execute(
    sql`UPDATE malm.execution_states SET action=${toJsonValue(action)}::jsonb WHERE execution_id=${scope.execution_id}`,
  );
  await admin.execute(
    sql`UPDATE malm.attempts SET status='running',may_have_started=true,launch_intent=${toJsonValue(kubernetesIntentRecord(launch))}::jsonb,sandbox=${toJsonValue(kubernetesSandboxRecord(identity, launch.intent_id))}::jsonb WHERE execution_id=${scope.execution_id}`,
  );
  const root = controllerAttemptDirectory(config, scope);
  const runtime = controllerRuntimeLocation(state, scope);
  const operation = {
    protocol: 'controller_kubernetes_v1',
    operation: 'place',
    directory: runtime.directory,
    context_id: '70000000-0000-4000-8000-000000000005',
    environment: {
      kubeconfig: '/fixture/child-kubeconfig',
      namespace: launch.namespace,
      image: launch.image,
    },
    scope,
    intent_id: launch.intent_id,
  };
  for (const [name, fact] of [
    ['launch-intent.json', { scope, intent: kubernetesIntentRecord(launch), operation }],
    [
      'runtime-requested.json',
      {
        scope,
        unit: runtime.unit,
        artifact_sha256: oldRelease,
        runtime_directory: runtime.directory,
      },
    ],
  ] as const) {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, name), JSON.stringify(fact));
  }
  const labels = { 'malm.io/intent': launch.intent_id, 'malm.io/controller': scope.controller_id };
  host.cluster.set(`pod/${identity.namespace}/${identity.name}`, { uid: identity.uid, labels });
  host.cluster.set(`persistentvolumeclaim/${identity.namespace}/${identity.name}`, {
    uid: identity.disk_uid,
    labels,
  });
  return { scope, config, action, identity, launch };
};

const loopFor = (config: ControllerLoop['config'], shutdown: AbortController) => {
  const loop: ControllerLoop = {
    config,
    pool: controller,
    store: createObjectStore({
      endpoint: config.S3_ENDPOINT,
      region: config.S3_REGION,
      accessKeyId: config.S3_ACCESS_KEY_ID,
      secretAccessKey: config.S3_SECRET_ACCESS_KEY,
    }),
    shutdown,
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
    running: () => !shutdown.signal.aborted,
    report: () => Promise.resolve(),
  };
  return loop;
};

/** Run the real controller loop until the execution leaves its active state, or time out. */
const runController = async (config: ControllerLoop['config'], execution: string) => {
  const shutdown = new AbortController();
  const loop = loopFor(config, shutdown);
  const running = withDatabaseSession(controller, (session) => coordinateController(loop, session));
  try {
    await vi.waitFor(
      async () => {
        const [row] = (
          await admin.execute(sql`SELECT status FROM malm.executions WHERE id=${execution}`)
        ).rows;
        expect(row).toStrictEqual({ status: 'failed' });
      },
      { timeout: 20000, interval: 250 },
    );
  } finally {
    shutdown.abort();
    await running;
  }
};

const statusOf = (execution: string) =>
  inOrganization(
    api,
    { actor: { kind: 'api-key', id: 'fixture-key' }, org_id: org },
    (tx, organization) =>
      readExecution(tx, organization, {
        params: { orgId: org, evaluationId: evaluation, executionId: execution },
        includeStatus: true,
      }),
  );

describe.skipIf(!dbUrl)('controller ends executions pinned to a replaced release', () => {
  useControllerDatabase();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let state = '';

  afterEach(async () => {
    host.kube.mockReset();
    host.cluster.clear();
    logged.mockClear();
    await rm(state, { recursive: true, force: true });
  });

  test('ends the stuck run failed with the cause after deleting its pod and disk by UID', async () => {
    state = await mkdtemp('/tmp/malm-rr-');
    const { scope, config, action, identity, launch } = await strandedTrial(
      join(state, 'state'),
      join(state, 'releases'),
    );
    host.kube.mockImplementation((_config, request) => {
      if (request['operation'] !== 'discard-unstarted') {
        return Promise.reject(new Error('Only the new release helper may run.'));
      }
      host.cluster.delete(`pod/${identity.namespace}/${identity.name}`);
      host.cluster.delete(`persistentvolumeclaim/${identity.namespace}/${identity.name}`);
      return Promise.resolve({ workspace_absent: true });
    });

    await runController(config, scope.execution_id);

    expect(host.kube.mock.calls).toStrictEqual([
      [
        config,
        {
          protocol: 'controller_kubernetes_v1',
          operation: 'discard-unstarted',
          directory: controllerRuntimeLocation(config.CONTROLLER_STATE_DIRECTORY, scope).directory,
          context_id: '70000000-0000-4000-8000-000000000005',
          environment: {
            kubeconfig: '/fixture/child-kubeconfig',
            namespace: launch.namespace,
            image: launch.image,
            apparmor: 'required',
          },
          scope,
          intent_id: launch.intent_id,
          identity,
        },
      ],
    ]);
    expect([...host.cluster.keys()]).toStrictEqual([]);
    const [stored] = (
      await admin.execute(sql`SELECT e.status,s.action,s.reserved_bytes,a.status AS attempt_status,
        a.retention_state,a.released_at IS NOT NULL AS released,a.failure
        FROM malm.executions e JOIN malm.execution_states s ON s.execution_id=e.id
        JOIN malm.attempts a ON a.execution_id=e.id WHERE e.id=${scope.execution_id}`)
    ).rows;
    expect(stored).toStrictEqual({
      status: 'failed',
      action: {
        ...action,
        phase: 'report',
        state: 'unknown',
        failure: 'release_replaced',
        failure_cause: cause,
      },
      reserved_bytes: '0',
      attempt_status: 'failed',
      retention_state: 'lost',
      released: true,
      failure: { protocol: 'trial_execution_failed_v1', scope, cause },
    });
    const { kubernetes_status: status } = await statusOf(scope.execution_id);
    expect({
      execution_failure: status?.execution_failure,
      trial_failures: status?.trial_failures,
    }).toStrictEqual({
      execution_failure: cause,
      trial_failures: [{ trial_id: scope.trial_id, attempt: scope.attempt, ...cause }],
    });
  }, 60000);

  test.each([
    ['a same-labelled replacement holds the pod name', 'pod', 'replaced-uid'],
    [
      'the disk has its recorded UID but lost its Malm labels',
      'persistentvolumeclaim',
      'no-labels',
    ],
  ] as const)(
    'leaves what it cannot prove it owns when %s, records that, and still ends the run',
    async (_name, kind, change) => {
      state = await mkdtemp('/tmp/malm-rr-');
      const { scope, config, identity } = await strandedTrial(
        join(state, 'state'),
        join(state, 'releases'),
      );
      const key = `${kind}/${identity.namespace}/${identity.name}`;
      const original = host.cluster.get(key);
      expect.assert(original);
      host.cluster.set(
        key,
        change === 'replaced-uid'
          ? { ...original, uid: '70000000-0000-4000-8000-0000000000ff' }
          : { ...original, labels: {} },
      );
      const before = Object.fromEntries(host.cluster);
      host.kube.mockRejectedValue(new Error('Only the new release helper may run.'));

      await runController(config, scope.execution_id);

      expect(host.kube).not.toHaveBeenCalled();
      expect(Object.fromEntries(host.cluster)).toStrictEqual(before);
      const kept = logged.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('"event":"controller_release_replaced_resource_kept"'));
      expect(
        kept.map((line) => line.includes('"code":"CONTROLLER_RELEASE_REPLACED_RESOURCE_KEPT"')),
      ).toStrictEqual([true]);
      expect(
        (
          await admin.execute(
            sql`SELECT released_at IS NOT NULL AS released FROM malm.attempts WHERE execution_id=${scope.execution_id}`,
          )
        ).rows,
      ).toStrictEqual([{ released: true }]);
    },
    60000,
  );
});
