import { chmod, chown, lstat, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import { canonicalJson, toJsonValue, parseJson } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database } from '../../../database/connection.ts';
import {
  analysisCheckpointSchema,
  analysisArtifactLimits,
  analysisSourceIdentity,
  checkpointFileSchema,
  analysisExecutionSchema,
  trialForId,
  controllerReviewerPlacementSchema,
} from '@malm/eval-contracts';
import type { analysisRowSchema } from '../analysis.schema.ts';
import {
  analysisControllerScope,
  analysisReviewerContext,
  withAnalysisController,
  renewAnalysis,
  freezeAnalysisInput,
  finishAnalysis,
  grantAnalysisTransfer,
  reserveAnalysisPublication,
  analysisOrganizationLive,
  analysisExecutionCancelled,
  readyAnalysisBlocked,
  analysisReadyCancelledMessage,
  analysisRestartInterimMessage,
  analysisOutputRecoveryMessage,
} from '../controller.ts';
import { launchAnalysisReviewer } from '../reviewer.ts';
import { analysisPreparationMessage, analysisRuntimeUnavailableMessage } from '../selection.ts';
import { analysisPrefix } from '../artifacts.ts';
import { analysisReviewerOwner } from './reviewer.ts';
import { ControllerAnalysisDrainError } from './drain.ts';
import { stageAnalysisInputs } from './inputs.ts';
import { publishAnalysisOutput } from './output.ts';
import {
  analysisIntentSchema,
  analysisPreparedSchema,
  analysisOutputSchema,
  analysisLaunchSchema,
} from './controller.schema.ts';
import type { ExecutionControllerConfig } from '../../executions/controller/config.schema.ts';
import { optionalControllerFact, saveControllerFact } from '../../executions/controller/state.ts';
import { pinnedControllerRuntime } from '../../executions/controller/release.ts';
import { runBoundedChild } from '../../executions/controller/runtime/child.ts';
import { childHostProof } from '../../executions/controller/runtime/child-pod.ts';
import { controllerModelCredential } from '../../executions/controller/model.ts';
import { openCaptureFile } from '../../executions/controller/capture/files.ts';
import { reclaimTreeFromRuntime } from '../../executions/controller/runtime-directory.ts';
import {
  planControllerReviewer,
  placeControllerReviewer,
  stopSavedReviewer,
  releaseSavedReviewer,
  recoverUnstartedReviewer,
  captureSavedReviewer,
} from '../../executions/controller/reviewers/runtime.ts';

/** Input evidence is capped at 128 MiB and the declared output at 192 MiB, with headroom. */
const analysisChildDiskMiB = 384;

type RestartRow = Pick<
  z.infer<typeof analysisRowSchema>,
  'evaluation_id' | 'execution_id' | 'source' | 'reviewer_index'
>;

/**
 * Explain a terminal stop that a platform restart caused, not a user cancellation. It names the
 * exact resubmit command with the row's ids, source and analyst, ready to authorize.
 */
export const analysisRestartMessage = (row: RestartRow) =>
  'Interrupted by a platform restart before the analyst finished. Resubmitting is safe: ' +
  `malm analysis start --evaluation ${row.evaluation_id} --execution ${row.execution_id}` +
  ('kind' in row.source ? ' --source ready' : '') +
  (row.reviewer_index === 0 ? '' : ` --reviewer ${String(row.reviewer_index)}`) +
  ' --yes (use --dry-run instead of --yes to preview first).';

/**
 * Resolve the analysis's pinned runtime exactly like executions do. Without its sealed runtime
 * nothing can prepare or release the row, so settle it instead of retrying forever. A cancel
 * request wins over the failure. A row with an unreleased reviewer stays held: its release needs
 * the runtime.
 */
export const resolveAnalysisRuntime = async (
  config: ExecutionControllerConfig,
  pool: Database,
  scope: ReturnType<typeof analysisControllerScope>,
  artifactSha256: string,
) => {
  try {
    const { runtime, manifest } = await pinnedControllerRuntime(config, artifactSha256);
    if (
      !manifest.files['dist/controller-analysis.js'] ||
      !manifest.files['dist/controller-analysis-prepare.js']
    ) {
      throw new Error('Analysis requires its original sealed preparation/reviewer runtime.');
    }
    return runtime;
  } catch (error) {
    const observed = await withAnalysisController(pool, scope, (_client, value) =>
      Promise.resolve(value),
    );
    if (!observed.reviewer?.placement_requested || observed.reviewer.release_proof) {
      await finishAnalysis(pool, scope, {
        status: observed.cancel_requested_at ? 'cancelled' : 'error',
        released: true,
        message: observed.cancel_requested_at
          ? 'Analysis cancelled before model launch.'
          : analysisRuntimeUnavailableMessage,
      });
    }
    throw error;
  }
};

/** Analysis owns its queue, nonce and output; source execution heads and grades are read-only. */
export const runControllerAnalysis = async (
  config: ExecutionControllerConfig,
  pool: Database,
  store: ObjectStore,
  row: z.infer<typeof analysisRowSchema>,
  signal: AbortSignal,
  shutdown: AbortSignal,
) => {
  if (!row.controller_id || !row.artifact_sha256) {
    throw new Error('Analysis needs its durable owner and pinned runtime.');
  }
  const identity = analysisSourceIdentity(row.source);
  const scope = analysisControllerScope(row, row.controller_id);
  const runtime = await resolveAnalysisRuntime(config, pool, scope, row.artifact_sha256);
  const hash = canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
  const root = join(config.CONTROLLER_STATE_DIRECTORY, 'analyses', hash);
  await mkdir(root, { recursive: true, mode: 0o750 });
  for (const path of [dirname(root), root]) {
    await chmod(path, 0o750);
    await chown(path, 0, 2000);
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.uid !== 0 ||
      info.gid !== 2000 ||
      info.mode & 0o027
    ) {
      throw new Error('Analysis requires private original controller directories.');
    }
  }
  const directory = join(root, 'runtime');
  const runtimeRecord = async <S extends z.ZodType>(
    path: string,
    schema: S,
  ): Promise<z.infer<S> | null> => {
    // Children own the runtime tree while they run; take it back before reading
    // any metadata they wrote.
    await reclaimTreeFromRuntime(directory);
    const info = await lstat(join(directory, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (!info) {
      return null;
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 ** 2) {
      throw new Error('Analysis runtime metadata is invalid or oversized.');
    }
    const file = await openCaptureFile(directory, path, info.size);
    try {
      return schema.parse(parseJson((await file.readFile()).toString('utf8')));
    } finally {
      await file.close();
    }
  };
  const unit = 'malm-analysis-' + hash;
  const owner = analysisReviewerOwner(pool);
  const current = () =>
    withAnalysisController(pool, scope, (_client, value) => Promise.resolve(value));
  const lifetime = new AbortController();
  const heartbeatLifetime = new AbortController();
  const heartbeatSignal = AbortSignal.any([signal, heartbeatLifetime.signal]);
  const workSignal = AbortSignal.any([signal, lifetime.signal]);
  // Preparation launches no model, so shutdown stops it at once and leaves the row resumable.
  const prepareSignal = AbortSignal.any([workSignal, shutdown]);
  const heartbeat = (async () => {
    while (!heartbeatSignal.aborted) {
      await delay(10000, undefined, { signal: heartbeatSignal });
      const renewed = await renewAnalysis(pool, scope);
      if (
        !workSignal.aborted &&
        (renewed.cancel_requested_at || !(await analysisOrganizationLive(pool, scope)))
      ) {
        lifetime.abort();
      }
    }
  })().catch(() => {
    lifetime.abort();
  });
  // A previous controller died before its own catch left the row `running`, or a drain expiry
  // left the interim restart marker. Only those describe a platform restart: a normal analyst
  // failure is recovered without that explanation.
  const restartInterrupted =
    (row.status === 'running' && row.reviewer?.launch_requested === true) ||
    (row.status === 'recovery_required' && row.message === analysisRestartInterimMessage);
  try {
    let observed = await current();
    if (observed.output) {
      if (observed.reviewer && observed.anchor) {
        await releaseSavedReviewer(runtime, owner, scope, observed.anchor.trial_id);
      }
      return;
    }
    if (observed.cancel_requested_at && !observed.reviewer?.launch_requested) {
      if (observed.reviewer && observed.anchor) {
        await recoverUnstartedReviewer(
          runtime,
          owner,
          scope,
          observed.anchor.trial_id,
          observed.reviewer,
          config,
        );
      }
      await finishAnalysis(pool, scope, {
        status: 'cancelled',
        released: true,
        message: 'Analysis cancelled before model launch.',
      });
      return;
    }
    await childHostProof(config, unit);
    // A shutdown before the analyst launches must not prepare or start a model session. Leave the
    // claimed row for the next controller instead of settling it.
    if (shutdown.aborted && !observed.reviewer?.launch_requested) {
      return;
    }
    let frozen = await optionalControllerFact(join(root, 'input.json'), analysisIntentSchema);
    if (!frozen) {
      if (observed.reviewer?.launch_requested) {
        throw new Error(
          'Original frozen analysis input is missing; no model replay is authorized.',
        );
      }
      const invocation = await stageAnalysisInputs(
        pool,
        store,
        config.S3_BUCKET,
        observed,
        directory,
        prepareSignal,
      );
      if (Buffer.byteLength(JSON.stringify(invocation)) > 900 * 1024) {
        throw new Error('Analysis source metadata exceeds the durable input-record allowance.');
      }
      frozen = { invocation, artifact_sha256: row.artifact_sha256 };
      await saveControllerFact(join(root, 'input.json'), frozen);
    }
    if (
      frozen.artifact_sha256 !== row.artifact_sha256 ||
      frozen.invocation.directory !== directory ||
      frozen.invocation.analysis_id !== row.id ||
      frozen.invocation.source_sha256 !== identity.sha256 ||
      frozen.invocation.settings_sha256 !== row.settings_sha256
    ) {
      throw new Error('Analysis frozen input differs from its original allocation.');
    }
    if (!observed.input_sha256) {
      await runBoundedChild(
        runtime,
        {
          unit,
          directory,
          entry: 'controller-analysis-prepare.js',
          diskMiB: analysisChildDiskMiB,
          invocation: frozen.invocation,
        },
        prepareSignal,
      );
      await childHostProof(config, unit);
      const prepared = await runtimeRecord('prepared.json', analysisPreparedSchema);
      const first = frozen.invocation.trials[0];
      const anchor = first && trialForId(row.execution_id, row.source.config, first.entry.trial_id);
      if (!prepared || !first || !anchor) {
        throw new Error('Analysis input preparation failed; no model was launched.');
      }
      const outputBytes = Math.min(
        analysisArtifactLimits.bytes,
        prepared.evidence_bytes +
          2 * (checkpointFileSchema.shape.bytes.maxValue ?? analysisArtifactLimits.bytes),
      );
      // Staging and sealing cost five transfers per file. Allow one verification pass on recovery.
      await reserveAnalysisPublication(
        pool,
        scope,
        6 * outputBytes + 3 * analysisArtifactLimits.metadata,
        6 * (prepared.evidence_files + 2) + 3,
      );
      await freezeAnalysisInput(pool, scope, prepared.input_sha256, {
        ...anchor,
        attempt: first.entry.attempt,
      });
      observed = await current();
    }
    const anchor = observed.anchor;
    const agent = row.reviewer_agent;
    if (!anchor || !observed.input_sha256) {
      throw new Error('Analysis has no frozen source anchor.');
    }
    if (
      'kind' in observed.source &&
      readyAnalysisBlocked(
        observed.source,
        observed.reviewer?.launch_requested === true,
        await analysisExecutionCancelled(pool, scope),
      )
    ) {
      await finishAnalysis(pool, scope, {
        status: 'cancelled',
        released: true,
        message: analysisReadyCancelledMessage,
      });
      return;
    }
    const model = await controllerModelCredential(
      runtime,
      pool,
      {
        org_id: row.org_id,
        execution_id: row.execution_id,
        request_id: row.id,
        controller_id: row.controller_id,
        controller_epoch: 1,
        trial_id: anchor.trial_id,
        attempt: anchor.attempt,
        purpose: 'analysis',
      },
      agent,
      root,
      observed.reviewer?.launch_requested === true,
    );
    const reviewer = await planControllerReviewer(
      runtime,
      owner,
      scope,
      {
        ...anchor,
        context_id: analysisReviewerContext(scope),
        state: 'queued',
        reviewer: observed.reviewer,
      },
      root,
      model.network,
      agent.kind,
    );
    const launched = await optionalControllerFact(join(root, 'launch.json'), analysisLaunchSchema);
    if (
      launched &&
      (!reviewer.launch_requested ||
        launched.input_sha256 !== observed.input_sha256 ||
        launched.source_sha256 !== identity.sha256 ||
        launched.settings_sha256 !== row.settings_sha256)
    ) {
      throw new Error(
        'Local launch history and SQL differ. Retain the original reviewer without replay.',
      );
    }
    let output = await runtimeRecord('analysis-output.json', analysisOutputSchema);
    const resumingPublication = output !== null;
    if (!output) {
      let placement;
      let recovery;
      if (reviewer.launch_requested) {
        await stopSavedReviewer(runtime, owner, scope, anchor.trial_id, reviewer);
        recovery = {
          capture: await captureSavedReviewer(runtime, reviewer, root),
          status: observed.cancel_requested_at ? ('cancelled' as const) : ('unknown' as const),
        };
        placement = controllerReviewerPlacementSchema.parse({
          scope: reviewer.operation.scope,
          context_id: reviewer.operation.context_id,
          intent: reviewer.intent,
          identity: reviewer.identity,
          environment: {
            ...reviewer.operation.environment,
            kubeconfig: runtime.CONTROLLER_CHILD_KUBECONFIG,
          },
        });
      } else {
        // After shutdown no placement or model launch may happen. The catch leaves the claimed
        // preparation to the next controller rather than settling it here.
        shutdown.throwIfAborted();
        workSignal.throwIfAborted();
        placement = await placeControllerReviewer(
          runtime,
          owner,
          scope,
          { ...anchor, context_id: analysisReviewerContext(scope), state: 'queued', reviewer },
          reviewer,
          workSignal,
        );
        shutdown.throwIfAborted();
        await launchAnalysisReviewer(pool, scope);
        await saveControllerFact(join(root, 'launch.json'), {
          input_sha256: observed.input_sha256,
          source_sha256: identity.sha256,
          settings_sha256: row.settings_sha256,
        });
      }
      const invocation = analysisExecutionSchema.parse({
        ...frozen.invocation,
        protocol: 'analysis_execute_v1',
        input_sha256: observed.input_sha256,
        placement,
        python: config.CONTROLLER_PYTHON,
        model_base_url: model.base_url,
        model_nonce: model.nonce,
        ...(recovery ? { recovery } : {}),
      });
      const result = await runBoundedChild(
        runtime,
        {
          unit,
          directory,
          entry: 'controller-analysis.js',
          diskMiB: analysisChildDiskMiB,
          invocation,
          ...(recovery
            ? {}
            : {
                reviewer: { name: placement.identity.name, node: placement.identity.node_name },
              }),
        },
        recovery ? signal : workSignal,
      );
      await saveControllerFact(join(root, 'runtime-exit.json'), result);
      await childHostProof(config, unit);
      output = await runtimeRecord('analysis-output.json', analysisOutputSchema);
    }
    observed = await current();
    if (observed.reviewer?.launch_requested && !observed.reviewer.release_proof) {
      await stopSavedReviewer(runtime, owner, scope, anchor.trial_id, observed.reviewer);
    }
    if (!output) {
      throw new Error(
        'Analysis output requires original-pod recovery. No new model launch is authorized.',
      );
    }
    const manifest = analysisCheckpointSchema.parse(output.manifest);
    if (
      !(
        output.directory === join(directory, 'output') ||
        (dirname(dirname(output.directory)) === directory &&
          output.directory.endsWith('/report') &&
          /^recovered-[A-Za-z0-9]+$/u.test(dirname(output.directory).slice(directory.length + 1)))
      ) ||
      manifest.org_id !== row.org_id ||
      manifest.evaluation_id !== row.evaluation_id ||
      manifest.execution_id !== row.execution_id ||
      manifest.analysis_id !== row.id ||
      manifest.source_request_id !== identity.request_id ||
      manifest.source_sha256 !== identity.sha256 ||
      manifest.settings_sha256 !== row.settings_sha256 ||
      manifest.input_sha256 !== observed.input_sha256
    ) {
      throw new Error('Analysis output differs from the granted input and source identities.');
    }
    const ref = await publishAnalysisOutput(
      store,
      config.S3_BUCKET,
      root,
      analysisPrefix(row, row.id),
      { directory: output.directory, manifest },
      (bytes, operations) => grantAnalysisTransfer(pool, scope, bytes, operations, true),
      resumingPublication,
      signal,
    );
    await finishAnalysis(pool, scope, {
      // A drain deadline records `cancelled` in the child because the analyst was stopped on
      // TERM; nobody actually cancelled, so a restart-interrupted analysis settles `error`.
      status: observed.cancel_requested_at
        ? 'cancelled'
        : restartInterrupted && manifest.status === 'cancelled'
          ? 'error'
          : manifest.status,
      output: ref,
      ...(restartInterrupted && !observed.cancel_requested_at && manifest.status !== 'completed'
        ? { message: analysisRestartMessage(row) }
        : {}),
    });
    await releaseSavedReviewer(runtime, owner, scope, anchor.trial_id);
  } catch (error) {
    // The stop confirmation runs before the launch record is read (FOUND-208).
    await childHostProof(config, unit);
    const observed = await current();
    const launched = await optionalControllerFact(join(root, 'launch.json'), analysisLaunchSchema);
    const restartExpired = signal.aborted && signal.reason instanceof ControllerAnalysisDrainError;
    // A shutdown before the analyst launched is not an analysis failure: leave the claimed
    // preparation resumable for the next controller and launch no model.
    if (shutdown.aborted && !observed.reviewer?.launch_requested && !launched) {
      return;
    }
    if (observed.reviewer && (observed.reviewer.launch_requested || launched)) {
      if (!observed.output) {
        await stopSavedReviewer(
          runtime,
          owner,
          scope,
          observed.anchor?.trial_id ?? '',
          observed.reviewer,
        );
        await finishAnalysis(pool, scope, {
          status: 'recovery_required',
          message:
            restartExpired || restartInterrupted
              ? analysisRestartInterimMessage
              : analysisOutputRecoveryMessage,
        });
      }
    } else {
      if (observed.reviewer && observed.anchor) {
        await recoverUnstartedReviewer(
          runtime,
          owner,
          scope,
          observed.anchor.trial_id,
          observed.reviewer,
          config,
        );
      }
      await finishAnalysis(pool, scope, {
        status: observed.cancel_requested_at ? 'cancelled' : 'error',
        released: true,
        message: analysisPreparationMessage(error),
      });
    }
    throw error;
  } finally {
    lifetime.abort();
    heartbeatLifetime.abort();
    await heartbeat;
  }
};
