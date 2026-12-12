import { lstat, readFile, readdir, readlink, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { openDatabase, withDatabaseSession } from '../../../database/connection.ts';
import { startMetricsServer } from '../../../observability/telemetry.ts';
import { controllerAnalysisWaitingMetric } from './monitoring.ts';
import { controllerTelemetry, controllerMetrics } from './telemetry.ts';
import { createObjectStore } from '@malm/object-storage';
import { executionControllerConfigSchema, controllerStateOwnerSchema } from './config.schema.ts';
import { readControllerFact } from './state.ts';
import { reportControllerError } from './diagnostics.ts';
import { controllerLaunchFailureRecorded } from './launch-failure.ts';
import { verifyControllerRuntime } from './release.ts';
import {
  assertControllerDatabaseCa,
  assertControllerKubernetesAccess,
  writeControllerChildKubeconfig,
} from './control-access.ts';
import { errorCode } from '@malm/os-compat';
import type { ControllerLoop } from './loop-state.ts';
import { coordinateController } from './loop.ts';

const config = executionControllerConfigSchema.parse(process.env);
if (config.CONTROLLER_TRIAL_APPARMOR === 'local-unavailable') {
  const rehearsal = config.CONTROLLER_REHEARSAL === '1';
  process.stderr.write(
    JSON.stringify({
      event: 'controller_configuration_warning',
      timestamp: new Date().toISOString(),
      code: 'TRIAL_APPARMOR_LOCAL_UNAVAILABLE',
      enabled_by: rehearsal ? 'rehearsal' : 'local-install',
      message:
        `Trial pods omit the malm-kubernetes-trial-v1 Localhost AppArmor profile for this ` +
        `${rehearsal ? 'rehearsal install' : 'local install'}.`,
    }) + '\n',
  );
}
const root = config.CONTROLLER_STATE_DIRECTORY;
const info = await lstat(root);
if (
  !info.isDirectory() ||
  info.isSymbolicLink() ||
  info.uid !== 0 ||
  info.gid !== 2000 ||
  info.mode & 0o027
) {
  throw new Error('Controller state requires its private installed directory.');
}
const owner = await readControllerFact(join(root, 'owner.json'), controllerStateOwnerSchema);
if (owner.controller_id !== config.CONTROLLER_ID) {
  throw new Error('Controller state belongs to another coordinator.');
}
let locked = false;
for (const fd of await readdir('/proc/self/fd')) {
  try {
    if ((await readlink(`/proc/self/fd/${fd}`)) !== join(root, 'controller.lock')) {
      continue;
    }
    locked = (await readFile(`/proc/self/fdinfo/${fd}`, 'utf8')).split('\n').some((line) => {
      const parts = line.trim().split(/\s+/u);
      return (
        parts[0] === 'lock:' &&
        parts[2] === 'FLOCK' &&
        parts[4] === 'WRITE' &&
        parts[5] === String(process.pid)
      );
    });
    if (locked) {
      break;
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      throw error;
    }
  }
}
if (!locked) {
  throw new Error('Start the controller through its exclusive flock service.');
}
// Resolve Kubernetes access once: host installs keep their paths, pods use the
// ServiceAccount and the generated child kubeconfig.
await assertControllerDatabaseCa(config);
await assertControllerKubernetesAccess(config);
// Analysis reads this field directly, so record the generated path once here.
config.CONTROLLER_CHILD_KUBECONFIG = await writeControllerChildKubeconfig(config);
await mkdir(join(root, 'sockets'), { mode: 0o750, recursive: true });
const runtimeManifest = await verifyControllerRuntime(
  config.CONTROLLER_RUNTIME_DIRECTORY,
  config.CONTROLLER_RUNTIME_SHA256,
);
if (
  config.CONTROLLER_ADMISSION_ENABLED === '1' &&
  [
    'dist/controller-prepare.js',
    'dist/controller-report.js',
    'dist/controller-grade.js',
    'dist/controller-judge.js',
  ].some((name) => !runtimeManifest.files[name])
) {
  throw new Error(
    'New admissions require the complete preparation, grading and parent-report runtime.',
  );
}
const pool = openDatabase(config.CONTROLLER_DATABASE_URL);
const store = createObjectStore(
  {
    endpoint: config.S3_ENDPOINT,
    region: config.S3_REGION,
    accessKeyId: config.S3_ACCESS_KEY_ID,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY,
  },
  controllerTelemetry.operations,
);
const shutdown = new AbortController();
const stop = () => {
  shutdown.abort();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
const running = () => !shutdown.signal.aborted;
const report = async (
  error: unknown,
  scope?: Parameters<typeof reportControllerError>[2],
  trial?: string,
) => {
  // The launch recorder already emitted this failure's one diagnostic.
  if (running() && !controllerLaunchFailureRecorded(error)) {
    await reportControllerError(
      config,
      error,
      trial && scope ? { ...scope, trial_id: trial } : scope,
      trial ? 'controller_action_failed' : undefined,
    );
  }
};
const loop: ControllerLoop = {
  config,
  pool,
  store,
  shutdown,
  runtimeManifest,
  retryAfter: new Map(),
  captureFailures: new Map(),
  automaticReviewFailures: new Map(),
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
  running,
  report,
};
const metrics = await startMetricsServer(() => {
  const fresh = loop.countsHealthy && Date.now() - loop.observedAt < 30000;
  const states = [
    'queued',
    'preparing',
    'running',
    'finalizing',
    'completed',
    'failed',
    'stopping',
    'cancelled',
    'unknown',
  ];
  return (
    controllerMetrics() +
    [
      `malm_controller_state_source_healthy ${fresh ? '1' : '0'}`,
      `malm_controller_state_observed_timestamp_seconds ${String(loop.observedAt / 1000)}`,
      ...states.map(
        (status) =>
          `malm_controller_attempts{status="${status}"} ${fresh ? String(loop.counts.filter((row) => row.status === status).reduce((sum, row) => sum + row.count, 0)) : 'NaN'}`,
      ),
      ...['none', 'reserved', 'held', 'captured', 'released', 'lost'].map(
        (state) =>
          `malm_controller_retained_attempts{state="${state}"} ${fresh ? String(loop.counts.filter((row) => row.retention_state === state).reduce((sum, row) => sum + row.count, 0)) : 'NaN'}`,
      ),
      `malm_controller_active_runtime_trials ${String(loop.activeTrials)}`,
      `malm_controller_finalization_jobs ${String(loop.control.size)}`,
      `malm_controller_admission_blocked{reason="host_headroom"} ${loop.waitingForHeadroom ? '1' : '0'}`,
      `malm_controller_agent_activity_known ${fresh && loop.counts.every((row) => row.unobserved_running === 0) ? '1' : '0'}`,
      controllerAnalysisWaitingMetric(fresh, loop.analysisOldestWaitingSeconds),
    ].join('\n') +
    '\n'
  );
}, config.CONTROLLER_METRICS_PORT).catch(async (error: unknown) => {
  await reportControllerError(config, error, undefined, 'controller_metrics_start_failed');
  return undefined;
});
try {
  await withDatabaseSession(
    pool,
    (session) => coordinateController(loop, session),
    () => {
      process.exitCode = 1;
      shutdown.abort();
    },
  );
} finally {
  shutdown.abort();
  await loop.countJob;
  await metrics?.close();
  await controllerTelemetry.shutdown();
  await pool.$client.end();
  store.close();
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
}
