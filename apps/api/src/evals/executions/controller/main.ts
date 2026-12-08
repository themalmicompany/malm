import { lstat, readFile, readdir, readlink, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  assertRestrictedRole,
  openDatabase,
  withDatabaseSession,
} from '../../../database/connection.ts';
import type { DatabaseSession } from '../../../database/connection.ts';
import { sql } from 'drizzle-orm';
import { startMetricsServer } from '../../../observability/telemetry.ts';
import {
  controllerAnalysisWaitingMetric,
  readControllerAnalysisWaiting,
  readControllerCounts,
} from './monitoring.ts';
import {
  controllerTelemetry,
  controllerMetrics,
  measureControllerPhase,
  observeControllerPhase,
} from './telemetry.ts';
import { createObjectStore } from '@malm/object-storage';
import { ApiError } from '@malm/contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import { controllerPreparationResources } from '@malm/eval-contracts';
import {
  pendingControllerPreparations,
  pendingControllerActionRecoveries,
  claimControllerPreparation,
} from './actions/ownership.ts';
import { runControllerPreparation } from './preparation/main.ts';
import { runControllerReport } from './report/main.ts';
import { closeExhaustedAutomaticReview, runControllerSaved } from './saved/main.ts';
import {
  automaticJudgeResources,
  claimAutomaticJudge,
  pendingAutomaticJudges,
} from './actions/automatic-judge.ts';
import { pendingControllerSavedActions, claimControllerSavedAction } from './actions/saved.ts';
import {
  claimControllerReport,
  pendingControllerReports,
  claimUnownedControllerReport,
} from './actions/report.ts';
import type { ParentReservation } from './runtime/capacity.ts';
import {
  pendingAnalyses,
  claimAnalysis,
  analysisControllerScope,
  analysisReaderInstalled,
  refuseUnsupportedReadyAnalysis,
} from '../../analysis/controller.ts';
import { runControllerAnalysis } from '../../analysis/controller/main.ts';
import { drainControllerAnalysis } from '../../analysis/controller/drain.ts';
import { claimTrialAttempt, expireControllerAttempts, withControllerAttempt } from './ownership.ts';
import { controllerGateRowSchema } from './ownership.schema.ts';
import { pendingControllerRecoveries, pendingControllerAttempts } from './work.ts';
import { executionControllerConfigSchema, controllerStateOwnerSchema } from './config.schema.ts';
import { readControllerFact } from './state.ts';
import {
  activeAutomaticReviews,
  automaticReviewExclusions,
  automaticReviewKey,
} from './reviews.ts';
import { ControllerLaunchSkippedError, reportControllerError } from './diagnostics.ts';
import {
  controllerLaunchFailureRecorded,
  recordControllerLaunchFailure,
} from './launch-failure.ts';
import { verifyControllerRuntime, retainedControllerRuntime } from './release.ts';
import { controllerAttemptDirectory, runControllerTrials } from './runtime.ts';
import { recoverControllerAttempt } from './recovery.ts';
import { captureControllerAttempt } from './capture/main.ts';
import { releaseControllerCapture, resumeControllerRelease } from './capture/release.ts';
import {
  controllerBlockingLimit,
  controllerHasHeadroom,
  recordCapacityWait,
} from './runtime/capacity.ts';
import {
  assertControllerDatabaseCa,
  assertControllerKubernetesAccess,
  watchTrialPlacements,
  writeControllerChildKubeconfig,
} from './control.ts';
import { controllerRuntimeLocation } from './runtime/paths.ts';
import {
  pendingControllerMaterializations,
  materializeControllerExecution,
} from './materialization.ts';
import { errorCode } from '@malm/os-compat';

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
const retryAfter = new Map<string, number>();
/** Failed attempts per automatic review; reset by a controller restart. */
const automaticReviewFailures = new Map<string, number>();
const automaticReviewAttempts = 3;
const active = new Map<string, Promise<void>>();
const control = new Map<string, Promise<void>>();
const scopes = new Map<
  string,
  { scope: ControllerScope; runtimeUnit: string | null | undefined }
>();
let activeTrials = 0;
const parentActions = new Map<string, ParentReservation>();
const parentJobs = new Map<string, Promise<void>>();
const availableSavedReviewers = async (resources: ParentReservation['resources']) => {
  let available = 0;
  let upper = resources.concurrency;
  while (available < upper) {
    const concurrency = Math.ceil((available + upper) / 2);
    if (
      await controllerHasHeadroom(
        config,
        pool,
        scopes.values(),
        false,
        parentActions.values(),
        { ...resources, concurrency },
        'saved',
      )
    ) {
      available = concurrency;
    } else {
      upper = concurrency - 1;
    }
  }
  return available;
};
let parentRecoveryAfter: string | undefined;
let recoveryAfter: Pick<ControllerScope, 'execution_id' | 'trial_id' | 'attempt'> | undefined;
let waitingForHeadroom = false;
// The execution whose status currently says it waits for machine capacity.
let capacityWaitOn: { org_id: string; execution_id: string } | undefined;
let counts: Awaited<ReturnType<typeof readControllerCounts>> = [];
let analysisOldestWaitingSeconds = 0;
let observedAt = 0,
  countRetryAt = 0,
  countsHealthy = false;
let countJob: Promise<void> | undefined;
const metrics = await startMetricsServer(() => {
  const fresh = countsHealthy && Date.now() - observedAt < 30000;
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
      `malm_controller_state_observed_timestamp_seconds ${String(observedAt / 1000)}`,
      ...states.map(
        (status) =>
          `malm_controller_attempts{status="${status}"} ${fresh ? String(counts.filter((row) => row.status === status).reduce((sum, row) => sum + row.count, 0)) : 'NaN'}`,
      ),
      ...['none', 'reserved', 'held', 'captured', 'released', 'lost'].map(
        (state) =>
          `malm_controller_retained_attempts{state="${state}"} ${fresh ? String(counts.filter((row) => row.retention_state === state).reduce((sum, row) => sum + row.count, 0)) : 'NaN'}`,
      ),
      `malm_controller_active_runtime_trials ${String(activeTrials)}`,
      `malm_controller_finalization_jobs ${String(control.size)}`,
      `malm_controller_admission_blocked{reason="host_headroom"} ${waitingForHeadroom ? '1' : '0'}`,
      `malm_controller_agent_activity_known ${fresh && counts.every((row) => row.unobserved_running === 0) ? '1' : '0'}`,
      controllerAnalysisWaitingMetric(fresh, analysisOldestWaitingSeconds),
    ].join('\n') +
    '\n'
  );
}, config.CONTROLLER_METRICS_PORT).catch(async (error: unknown) => {
  await reportControllerError(config, error, undefined, 'controller_metrics_start_failed');
  return undefined;
});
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
const start = (
  jobs: Map<string, Promise<void>>,
  members: [ControllerScope, ...ControllerScope[]],
  work: () => Promise<void>,
  backoffAfterSuccess = true,
) => {
  const [scope] = members;
  const key = controllerAttemptDirectory(config, scope);
  const runtimeUnit =
    jobs !== active
      ? undefined
      : config.CONTROLLER_COMPUTE_IMAGE
        ? null
        : controllerRuntimeLocation(
            config.CONTROLLER_STATE_DIRECTORY,
            scope,
            members.length > 1 ? members : undefined,
          ).unit;
  for (const member of members) {
    scopes.set(controllerAttemptDirectory(config, member), { scope: member, runtimeUnit });
  }
  if (jobs === active) {
    activeTrials += members.length;
  }
  let retry = backoffAfterSuccess;
  const promise = Promise.resolve()
    .then(work)
    .catch(async (error: unknown) => {
      retry = true;
      await report(error, scope);
    })
    .finally(() => {
      jobs.delete(key);
      if (jobs === active) {
        activeTrials -= members.length;
      }
      for (const member of members) {
        const memberKey = controllerAttemptDirectory(config, member);
        scopes.delete(memberKey);
        if (retry) {
          retryAfter.set(memberKey, Date.now() + 10000);
        }
      }
    });
  jobs.set(key, promise);
};
const finalize = async (scope: ControllerScope) => {
  if (await resumeControllerRelease(config, pool, store, scope, shutdown.signal)) {
    return;
  }
  const started = await withControllerAttempt(pool, scope, (_client, row) =>
    Promise.resolve(row.task_may_have_started),
  );
  if (!started) {
    await recoverControllerAttempt(config, pool, scope);
    return;
  }
  const directory = controllerAttemptDirectory(config, scope);
  const others = [...scopes.entries()]
    .filter(([key]) => key !== directory)
    .map(([, value]) => value);
  if (!(await controllerHasHeadroom(config, pool, others, false, parentActions.values()))) {
    return;
  }
  const retained = await retainedControllerRuntime(
    config,
    controllerAttemptDirectory(config, scope),
  );
  const outcomeAt = await stat(join(directory, 'outcome.json'))
    .then((value) => value.mtimeMs)
    .catch(() => null);
  if (outcomeAt !== null) {
    observeControllerPhase('capture_queue', Math.max(0, Date.now() - outcomeAt) / 1000, scope);
  }
  await captureControllerAttempt(retained, pool, store, scope, shutdown.signal);
  await measureControllerPhase(
    'release',
    () => releaseControllerCapture(retained, pool, store, scope, shutdown.signal),
    scope,
  );
};
const coordinate = async (session: DatabaseSession) => {
  const locked = controllerGateRowSchema.parse(
    (
      await session.execute(
        sql`SELECT pg_try_advisory_lock(hashtextextended(${'malm-controller:' + config.CONTROLLER_ID},0)) AS live`,
      )
    ).rows[0],
  );
  if (!locked.live) {
    throw new Error('Another host already owns this execution controller.');
  }
  const placementWatch = watchTrialPlacements(config, shutdown.signal);
  const connectionWatch = (async () => {
    while (running()) {
      await delay(5000, undefined, { signal: shutdown.signal }).catch(() => {});
      if (running()) {
        await session.execute(sql`SELECT 1`);
      }
    }
  })().catch(() => {
    process.exitCode = 1;
    shutdown.abort();
  });
  try {
    await assertRestrictedRole(pool, 'malm_controller');
    console.log(
      JSON.stringify({
        event: 'controller_started',
        controller_id: config.CONTROLLER_ID,
        admission_enabled: config.CONTROLLER_ADMISSION_ENABLED === '1',
      }),
    );
    while (running()) {
      try {
        for (const [key, time] of retryAfter) {
          if (time <= Date.now()) {
            retryAfter.delete(key);
          }
        }
        if (!countJob && Date.now() >= countRetryAt) {
          countJob = Promise.all([
            readControllerCounts(
              pool,
              config.CONTROLLER_ID,
              [...scopes.values()]
                .filter((value) => value.runtimeUnit !== undefined)
                .map((value) => value.scope),
            ),
            readControllerAnalysisWaiting(pool),
          ])
            .then(([value, oldestWaitingSeconds]) => {
              counts = value;
              analysisOldestWaitingSeconds = oldestWaitingSeconds;
              observedAt = Date.now();
              countsHealthy = true;
            })
            .catch(() => {
              countsHealthy = false;
            })
            .finally(() => {
              countRetryAt = Date.now() + 5000;
              countJob = undefined;
            });
        }
        await expireControllerAttempts(pool);
        const admitting = config.CONTROLLER_ADMISSION_ENABLED === '1';
        const held = await pendingControllerActionRecoveries(
          pool,
          config.CONTROLLER_ID,
          parentRecoveryAfter,
        );
        // Reviews on the same execution don't hold these back: the database refuses report claims
        // while any review action exists and manual saved work is never an automatic review.
        let parent = held.find(
          (action) =>
            ['preparation', 'saved', 'report'].includes(action.phase) &&
            !parentJobs.has('parent:' + action.scope.execution_id) &&
            !retryAfter.has('parent:' + action.scope.execution_id),
        );
        parentRecoveryAfter = held.length === 32 ? held.at(-1)?.scope.execution_id : undefined;
        if (
          !parent &&
          (await controllerHasHeadroom(
            config,
            pool,
            scopes.values(),
            false,
            parentActions.values(),
            automaticJudgeResources,
            'saved',
          ))
        ) {
          const { executions: excludedExecutions, reviews: excludedReviews } =
            automaticReviewExclusions([...parentJobs.keys(), ...retryAfter.keys()]);
          for (const candidate of await pendingAutomaticJudges(
            pool,
            config.CONTROLLER_ID,
            excludedExecutions,
            excludedReviews,
          )) {
            const { trial_id: trial, recovering, ...scope } = candidate;
            if (!recovering && !admitting && config.CONTROLLER_ADMISSION_ENABLED !== '1') {
              continue;
            }
            try {
              parent =
                (await claimAutomaticJudge(
                  pool,
                  scope,
                  trial,
                  config.CONTROLLER_RUNTIME_SHA256,
                  admitting,
                )) ?? undefined;
              if (parent) {
                break;
              }
            } catch (error) {
              await report(error, scope);
            }
          }
        }
        if (
          !parent &&
          config.CONTROLLER_ADMISSION_ENABLED === '1' &&
          (await controllerHasHeadroom(
            config,
            pool,
            scopes.values(),
            false,
            parentActions.values(),
          ))
        ) {
          for (const pending of await pendingControllerReports(pool, config.CONTROLLER_ID)) {
            const key = 'parent:' + pending.execution_id;
            if (parentJobs.has(key) || retryAfter.has(key)) {
              continue;
            }
            try {
              parent =
                (await claimUnownedControllerReport(
                  pool,
                  pending,
                  config.CONTROLLER_RUNTIME_SHA256,
                )) ?? (await claimControllerReport(pool, pending));
              break;
            } catch (error) {
              retryAfter.set(key, Date.now() + 10000);
              await report(error);
            }
          }
        }
        if (!parent && admitting) {
          for (const candidate of await pendingControllerSavedActions(pool, config.CONTROLLER_ID)) {
            const { resources, ...pending } = candidate;
            if (
              parentJobs.has('parent:' + pending.execution_id) ||
              retryAfter.has('parent:' + pending.execution_id)
            ) {
              continue;
            }
            const available = await availableSavedReviewers(resources);
            if (!available) {
              continue;
            }
            const claimed = await claimControllerSavedAction(
              pool,
              pending,
              config.CONTROLLER_RUNTIME_SHA256,
              available,
            );
            if (claimed) {
              parent = claimed;
              break;
            }
          }
        }
        if (
          !parent &&
          admitting &&
          (await controllerHasHeadroom(
            config,
            pool,
            scopes.values(),
            true,
            parentActions.values(),
            controllerPreparationResources,
          ))
        ) {
          for (const pending of await pendingControllerPreparations(pool, config.CONTROLLER_ID)) {
            if (parentJobs.has('parent:' + pending.execution_id)) {
              continue;
            }
            const claimed = await claimControllerPreparation(
              pool,
              pending,
              config.CONTROLLER_RUNTIME_SHA256,
              controllerPreparationResources,
            );
            if (claimed) {
              parent = claimed;
              break;
            }
          }
        }
        if (parent) {
          const action = parent;
          const reviewTrial = action.automatic_trial_id;
          const key = reviewTrial
            ? automaticReviewKey(action.scope.execution_id, reviewTrial)
            : 'parent:' + action.scope.execution_id;
          let retryDelay = reviewTrial ? 0 : 10000;
          const concurrency =
            action.phase === 'saved' && action.resources.concurrency > 1 && held.includes(action)
              ? await availableSavedReviewers(action.resources)
              : action.resources.concurrency;
          parentActions.set(key, {
            ...action,
            resources: { ...action.resources, concurrency: Math.max(1, concurrency) },
          });
          if (reviewTrial) {
            console.log(
              JSON.stringify({
                event: 'controller_automatic_review',
                state: 'started',
                execution_id: action.scope.execution_id,
                trial_id: reviewTrial,
                active_reviews: activeAutomaticReviews(parentActions.keys()),
              }),
            );
          }
          const job = (
            action.phase === 'preparation'
              ? runControllerPreparation(config, pool, store, action, shutdown.signal)
              : action.phase === 'saved'
                ? runControllerSaved(config, pool, store, action, shutdown.signal, concurrency)
                : runControllerReport(config, pool, store, action, shutdown.signal)
          )
            .then(() => {
              automaticReviewFailures.delete(key);
            })
            .catch(async (error: unknown) => {
              retryDelay = 10000;
              await report(error, action.scope, reviewTrial ?? undefined);
              if (error instanceof ApiError && error.code === 'REVIEW_RECOVERY_REQUIRED') {
                retryDelay = 3600000;
              } else if (reviewTrial) {
                const failures = (automaticReviewFailures.get(key) ?? 0) + 1;
                automaticReviewFailures.set(key, failures);
                if (failures >= automaticReviewAttempts) {
                  // A re-claimed review is never eligible again, so more retries only repeat the failure.
                  await closeExhaustedAutomaticReview(config, pool, action)
                    .then((closed) => {
                      if (closed) {
                        automaticReviewFailures.delete(key);
                        console.error(
                          JSON.stringify({
                            event: 'controller_automatic_review',
                            state: 'failed',
                            code: 'CONTROLLER_REVIEW_ATTEMPTS_EXHAUSTED',
                            message: `The automatic review failed ${String(failures)} times and was closed as failed.`,
                            execution_id: action.scope.execution_id,
                            trial_id: reviewTrial,
                            controller_id: action.scope.controller_id,
                          }),
                        );
                      }
                    })
                    .catch((closeError: unknown) => report(closeError, action.scope, reviewTrial));
                }
              }
            })
            .finally(() => {
              parentActions.delete(key);
              parentJobs.delete(key);
              if (reviewTrial) {
                console.log(
                  JSON.stringify({
                    event: 'controller_automatic_review',
                    state: 'finished',
                    execution_id: action.scope.execution_id,
                    trial_id: reviewTrial,
                    active_reviews: activeAutomaticReviews(parentActions.keys()),
                  }),
                );
              }
              if (retryDelay) {
                retryAfter.set(key, Date.now() + retryDelay);
              }
            });
          parentJobs.set(key, job);
        }
        if (
          runtimeManifest.files['dist/controller-analysis.js'] &&
          (await controllerHasHeadroom(
            config,
            pool,
            scopes.values(),
            false,
            parentActions.values(),
          ))
        ) {
          for (const pending of await pendingAnalyses(pool, config.CONTROLLER_ID)) {
            const key = 'analysis:' + pending.id;
            if (
              pending.status === 'queued' &&
              'kind' in pending.source &&
              !analysisReaderInstalled(runtimeManifest, 'ready')
            ) {
              // Settle once without a lease or grant; never let an incapable reader claim it.
              await refuseUnsupportedReadyAnalysis(pool, pending);
              continue;
            }
            if (
              parentJobs.has(key) ||
              retryAfter.has(key) ||
              (pending.status === 'queued' && !admitting)
            ) {
              continue;
            }
            const claimed = await claimAnalysis(
              pool,
              pending,
              config.CONTROLLER_ID,
              config.CONTROLLER_RUNTIME_SHA256,
            );
            if (!claimed) {
              continue;
            }
            const scope = analysisControllerScope(claimed, config.CONTROLLER_ID);
            parentActions.set(key, {
              scope,
              phase: 'analysis',
              resources: {
                concurrency: 1,
                cpu_millis: 2500,
                memory_mib: 2816,
                disk_mib: 2048,
                pids: 256,
                timeout_seconds: 0,
                model_calls: 16,
                model_tokens: 524288,
              },
            });
            // The drain covers an analyst launched before or during this controller; the
            // shutdown signal separately refuses any placement or launch after SIGTERM.
            const drain = drainControllerAnalysis(shutdown.signal);
            const job = runControllerAnalysis(
              config,
              pool,
              store,
              claimed,
              drain.signal,
              shutdown.signal,
            )
              .catch((error: unknown) => report(error, scope))
              .finally(() => {
                drain.dispose();
                parentJobs.delete(key);
                parentActions.delete(key);
                retryAfter.set(key, Date.now() + 10000);
              });
            parentJobs.set(key, job);
            break;
          }
        }
        for (const item of admitting ? await pendingControllerMaterializations(pool) : []) {
          shutdown.signal.throwIfAborted();
          await materializeControllerExecution(pool, item.org_id, item.execution_id);
        }
        const recoveries = await pendingControllerRecoveries(
          pool,
          config.CONTROLLER_ID,
          recoveryAfter,
        );
        let next = recoveries.length === 32 ? recoveries.at(-1) : undefined;
        for (const scope of recoveries) {
          const directory = controllerAttemptDirectory(config, scope);
          if (scopes.has(directory) || retryAfter.has(directory)) {
            continue;
          }
          const entries = await readdir(directory).catch((error): string[] => {
            if (errorCode(error) === 'ENOENT') {
              return [];
            }
            throw error;
          });
          if (entries.includes('outcome.json')) {
            start(control, [scope], async () => {
              await finalize(scope);
            });
            next = scope;
            break;
          }
          start(control, [scope], async () => {
            const released = await resumeControllerRelease(
              config,
              pool,
              store,
              scope,
              shutdown.signal,
            );
            const outcome = released
              ? 'release-acknowledged'
              : await recoverControllerAttempt(config, pool, scope);
            console.log(
              JSON.stringify({
                event: 'controller_capture_pending',
                outcome,
                execution_id: scope.execution_id,
                trial_id: scope.trial_id,
              }),
            );
          });
          next = scope;
          break;
        }
        recoveryAfter = next;
        let admitted = 0;
        for (let round = 0; admitting && round < 32 && admitted < 32; round++) {
          let progress = false;
          for (const pending of await pendingControllerAttempts(pool, config.CONTROLLER_ID)) {
            shutdown.signal.throwIfAborted();
            const blockingLimit = await controllerBlockingLimit(
              config,
              pool,
              scopes.values(),
              true,
              parentActions.values(),
            );
            if (blockingLimit !== null) {
              if (capacityWaitOn && capacityWaitOn.execution_id !== pending.execution_id) {
                await recordCapacityWait(pool, capacityWaitOn, null);
              }
              capacityWaitOn = pending;
              await recordCapacityWait(pool, pending, blockingLimit);
              if (!waitingForHeadroom) {
                console.log(
                  JSON.stringify({
                    event: 'controller_admission_waiting',
                    reason: 'host_headroom',
                  }),
                );
              }
              waitingForHeadroom = true;
              break;
            }
            if (waitingForHeadroom) {
              console.log(JSON.stringify({ event: 'controller_admission_resumed' }));
              waitingForHeadroom = false;
            }
            if (capacityWaitOn) {
              await recordCapacityWait(pool, capacityWaitOn, null);
              capacityWaitOn = undefined;
            }
            const claimedAt = performance.now();
            const scope = await claimTrialAttempt(pool, pending);
            if (!scope) {
              continue;
            }
            progress = true;
            admitted++;
            const members = [{ scope, claimedAt }];
            const extra = Math.min(config.CONTROLLER_TRIALS_PER_RUNTIME - 1, 32 - admitted);
            if (extra > 0) {
              for (const next of await pendingControllerAttempts(
                pool,
                config.CONTROLLER_ID,
                scope.execution_id,
                extra,
              )) {
                if (
                  !config.CONTROLLER_COMPUTE_IMAGE &&
                  !(await controllerHasHeadroom(
                    config,
                    pool,
                    scopes.values(),
                    false,
                    parentActions.values(),
                  ))
                ) {
                  break;
                }
                const claimedAt = performance.now();
                const member = await claimTrialAttempt(pool, next);
                if (member) {
                  members.push({ scope: member, claimedAt });
                  admitted++;
                }
              }
            }
            start(
              active,
              [scope, ...members.slice(1).map((member) => member.scope)],
              async () => {
                const launchSecretValues: string[] = [];
                try {
                  await measureControllerPhase(
                    'runtime',
                    () =>
                      runControllerTrials(
                        config,
                        pool,
                        store,
                        members,
                        shutdown.signal,
                        placementWatch.wait,
                        runtimeManifest.controller_stdio === true,
                        launchSecretValues,
                      ),
                    scope,
                  );
                } catch (error) {
                  if (!shutdown.signal.aborted) {
                    await recordControllerLaunchFailure(
                      config,
                      error instanceof ControllerLaunchSkippedError
                        ? error.scopes
                        : members.map((member) => member.scope),
                      error,
                      launchSecretValues,
                    );
                  }
                  throw error;
                }
              },
              false,
            );
            if (admitted >= 32) {
              break;
            }
          }
          if (!progress) {
            break;
          }
        }
      } catch (error) {
        await report(error);
      }
      await delay(1000, undefined, { signal: shutdown.signal }).catch(() => {});
    }
  } finally {
    shutdown.abort();
    await Promise.allSettled([...active.values(), ...control.values(), ...parentJobs.values()]);
    await connectionWatch;
    await placementWatch.closed;
  }
};
try {
  await withDatabaseSession(pool, coordinate, () => {
    process.exitCode = 1;
    shutdown.abort();
  });
} finally {
  shutdown.abort();
  await countJob;
  await metrics?.close();
  await controllerTelemetry.shutdown();
  await pool.$client.end();
  store.close();
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
}
