import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiError, canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database } from '../../../../database/connection.ts';
import {
  controllerFailureCauseSchema,
  controllerPreparationInvocationSchema,
  controllerPreparationObservationSchema,
  controllerPreparationRequest,
  controllerPreparationStopSchema,
  controllerPreparationNoStartSchema,
  controllerPreparationExitSchema,
  controllerPreparedImageSchema,
  preparationOptionsFromRequest,
  preparationPodFinishedSchema,
  preparedRegistryImageSchema,
} from '@malm/eval-contracts';
import type {
  controllerExecutionActionSchema,
  portablePreparationResultSchema,
  preparationPodStoppedSchema,
} from '@malm/eval-contracts';
import {
  readControllerActionWork,
  requestControllerPreparation,
  renewControllerAction,
  markControllerActionUncertain,
  failControllerPreparation,
  commitControllerPreparation,
  findReusableControllerPreparation,
  reuseControllerPreparation,
} from '../actions/ownership.ts';
import type { z } from 'zod';
import { secretUnavailable } from '../../../../secrets/policy.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { pinnedControllerRuntime } from '../release.ts';
import { runControllerRegistry } from '../runtime/child.ts';
import { stageControllerInputs } from './inputs.ts';
import { ChildPodError, recoverPreparationPod } from '../runtime/child-pod.ts';
import { controllerTargetCredentials } from '../credentials.ts';
import { errorCode, exitCode } from '@malm/os-compat';
import {
  readBuilderExport,
  registryCredentials,
  runBuilderPreparation,
  validateBuilderArchive,
} from './builder.ts';

import {
  preparationIntentSchema,
  preparationIssuedSchema,
  publishRequestedSchema,
} from './preparation.schema.ts';
import {
  ControllerOperationError,
  controlStrippedText,
  reportControllerError,
} from '../diagnostics.ts';

/**
 * The only refusals whose message is written for the user. Every other failure
 * keeps its cause in the private diagnostic and shows a generic reason.
 */
const userRefusals: Record<string, string> = {
  PREPARATION_INTERFACE_UNSUPPORTED:
    'Switch the eval to a CLI interface (published package or uploaded Linux executable), a stdio MCP server from a published package, a plugin from an npm package, or a remote HTTP MCP server, then run eval setup again.',
  PREPARATION_LOCAL_SOURCE_INVALID:
    'Point source.path at a single raw Linux executable (ELF) for the eval platform, then run eval setup again.',
  PREPARATION_DOWNLOAD_FAILED:
    'Use a public HTTPS release URL for the executable, then run eval setup again.',
  PREPARATION_DOWNLOAD_CHECKSUM_MISMATCH:
    'Verify the release URL and the publisher checksum, then run eval setup again.',
  PREPARATION_DOWNLOAD_INVALID:
    'Point source.url at a single Linux executable for the eval platform, then run eval setup again.',
  PREPARATION_LOCAL_SOURCE_TOO_LARGE:
    'Supply a smaller Linux executable, or raise disk_mib if the message names the disk budget, then run eval setup again.',
  PREPARATION_OUT_OF_MEMORY:
    'Run eval setup again; if it repeats, ask the Malm operator to raise the preparation memory.',
  PREPARATION_DISK_EXHAUSTED:
    'Run eval setup again; if it repeats, ask the Malm operator to raise the preparation disk.',
  PREPARATION_BUILDER_LOST:
    'Run eval setup again, with fewer evals preparing in parallel if several were running.',
  PREPARATION_TRANSFER_TIMEOUT:
    'Run eval setup again; if it repeats, ask the Malm operator about the transfer limit.',
  PREPARATION_TRANSFER_FAILED:
    'Run eval setup again; if it repeats, ask the server operator to read the controller diagnostics for this execution.',
};

/** One failure line is enough to name the cause; the archive or transcript is never retained. */
const preparationCauseBytes = 2048;

/**
 * One bounded, control-free account of a failure chain: every named cause with
 * its own exit or errno code and the nearest exit status. A subprocess's stderr
 * is already inside its own message, so it is never emitted a second time.
 */
const preparationFailure = (error: unknown) => {
  const parts: string[] = [];
  let exit: number | undefined;
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    exit ??= exitCode(current);
    const code = exitCode(current) ?? errorCode(current);
    const label = code === undefined ? current.name : `${current.name}[${String(code)}]`;
    const message = controlStrippedText(current.message);
    if (message) {
      parts.push(`${label}: ${message}`.slice(0, preparationCauseBytes));
    }
    current = current.cause;
  }
  return { cause: parts.join(' <- '), exit };
};

/**
 * Every terminal preparation failure leaves one correlated private diagnostic:
 * its stable code, the action's ids, and the cause (exit status, bounded stderr
 * tail and the underlying error chain). The stderr never reaches the controller
 * log, and control characters are stripped before it reaches the receipt.
 */
const reportPreparationFailure = async (
  config: ExecutionControllerConfig,
  scope: z.infer<typeof controllerExecutionActionSchema>['scope'],
  failure: {
    code: string;
    reason: string;
    exitCode?: number | null | undefined;
    stderr?: string | undefined;
    error?: unknown;
  },
) => {
  const detail = failure.error ? preparationFailure(failure.error) : undefined;
  const stderr = failure.stderr?.trim()
    ? controlStrippedText(failure.stderr).slice(-preparationCauseBytes)
    : undefined;
  const exitCodeValue = failure.exitCode ?? detail?.exit;
  const cause = detail?.cause ?? '';
  const text = controlStrippedText(
    [
      failure.reason,
      exitCodeValue !== undefined ? `exit=${String(exitCodeValue)}` : undefined,
      stderr ? `stderr=${stderr}` : undefined,
      cause ? `cause=${cause}` : undefined,
    ]
      .filter((part): part is string => Boolean(part))
      .join('; '),
  ).slice(0, 4096);
  // The message already carries the stripped chain; the raw error stays out of
  // the receipt because its own message can embed unstripped tool output.
  await reportControllerError(
    config,
    new ControllerOperationError(failure.code, text),
    scope,
    'controller_preparation_failed',
  );
};

/** One durable build grant; recovery only stops, observes and publishes its original bytes. */
export const runControllerPreparation = async (
  config: ExecutionControllerConfig,
  pool: Database,
  store: ObjectStore,
  action: z.infer<typeof controllerExecutionActionSchema>,
  signal: AbortSignal,
) => {
  const scope = action.scope;
  const work = await readControllerActionWork(pool, scope);
  if (
    work.prepared_image ||
    work.controller_action.phase !== 'preparation' ||
    work.controller_action.state === 'finished'
  ) {
    return;
  }
  const { runtime } = await pinnedControllerRuntime(config, action.artifact_sha256);
  const hash = canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
  const directory = join(config.CONTROLLER_STATE_DIRECTORY, 'preparations', hash);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const unit = `malm-preparation-${hash}`;
  if (!work.controller_action.request_sha256) {
    // An unchanged revision reuses its verified prepared image; a missing or changed image
    // builds fresh, and a registry error retries on the next tick.
    const reusable = await findReusableControllerPreparation(pool, scope);
    const reply = reusable
      ? await runControllerRegistry(
          runtime,
          {
            operation: 'verify',
            image_export: reusable.preparation.image_export,
            ...registryCredentials(config),
          },
          signal,
        )
      : null;
    if (reusable && reply?.code === 0) {
      const verified = preparedRegistryImageSchema.parse(parseJson(reply.stdout));
      if (
        canonicalJson(toJsonValue(verified)).hash ===
        canonicalJson(toJsonValue(reusable.registry)).hash
      ) {
        await reuseControllerPreparation(pool, scope, reusable);
        console.log(
          JSON.stringify({
            event: 'controller_preparation_reused',
            execution_id: scope.execution_id,
            image: verified.image,
          }),
        );
        return;
      }
    }
  }
  const claimedCredentials =
    work.controller_action.state === 'claimed'
      ? await controllerTargetCredentials(runtime, pool, scope, work.config, directory, signal)
          .then(({ policy, ...credentials }) => ({
            ...credentials,
            policy: policy.map(({ vault, ...binding }) => {
              if (vault === undefined) {
                throw secretUnavailable();
              }
              return { ...binding, vault };
            }),
          }))
          .catch(async (error: unknown) => {
            if (
              !signal.aborted &&
              error instanceof ApiError &&
              (error.code === 'CONNECTION_VERSION_UNAVAILABLE' ||
                error.code === 'CONNECTION_CHANGED')
            ) {
              if (work.controller_action.request_sha256) {
                await markControllerActionUncertain(pool, scope);
              } else {
                const status = await failControllerPreparation(pool, scope);
                if (status === 'failed') {
                  await reportPreparationFailure(config, scope, {
                    code: error.code,
                    reason: 'Preparation could not resolve its connection credentials.',
                    error,
                  });
                }
              }
            }
            throw error;
          })
      : null;
  const request = controllerPreparationRequest(
    scope,
    work.config,
    work.input_manifest.sha256,
    action.resources,
  );
  if (config.CONTROLLER_PROTECTED_ADDRESSES.length) {
    request.protected_addresses = config.CONTROLLER_PROTECTED_ADDRESSES;
  }
  const invocation = controllerPreparationInvocationSchema.parse({ operation: 'prepare', request });
  const intent = preparationIntentSchema.parse({
    ...invocation,
    scope,
    artifact_sha256: action.artifact_sha256,
  });
  await saveControllerFact(join(directory, 'intent.json'), intent);
  const issuedPath = join(directory, 'launch-requested.json');
  const publishRequestedPath = join(directory, 'publish-requested.json');
  const issuedValue = preparationIssuedSchema.parse({
    scope,
    artifact_sha256: action.artifact_sha256,
  });
  const lifetime = new AbortController();
  const taskSignal = AbortSignal.any([signal, lifetime.signal]);
  const heartbeat = (async () => {
    while (!taskSignal.aborted && work.controller_action.state === 'claimed') {
      await delay(15000, undefined, { signal: taskSignal }).catch(() => {});
      taskSignal.throwIfAborted();
      if (!(await renewControllerAction(pool, scope, claimedCredentials?.policy))) {
        lifetime.abort();
      }
    }
  })().catch(() => {
    lifetime.abort();
  });
  let launched: { code: number | null; stdout: string; stderr: string } | undefined;
  /** The controller's own exit observation, retained when a restart loses `launched`. */
  let recordedExitCode: number | null | undefined;
  let issued: z.infer<typeof preparationIssuedSchema> | null = null;
  /**
   * The controller's configured runner and recorded facts. The commit refuses
   * a proof whose mode, pod identity or exit differs from these.
   */
  const preparationExpectation = () => ({
    ...(config.CONTROLLER_PREPARATION_NAMESPACE
      ? { preparation_pod_namespace: config.CONTROLLER_PREPARATION_NAMESPACE }
      : {}),
    preparation_pod_mode: true,
    preparation_exit_code: launched?.code ?? recordedExitCode ?? null,
  });
  /**
   * The one pod-success predicate shared by the live and recovered paths: a
   * tagged pod receipt with the controller-observed zero exit and no refusal or
   * note. A pod cannot certify its own success, so both facts must agree.
   */
  const cleanPodReceipt = (
    receipt: z.infer<typeof preparationPodStoppedSchema> | null | undefined,
    exit: number | null | undefined,
  ): receipt is z.infer<typeof preparationPodStoppedSchema> =>
    receipt != null &&
    exit === 0 &&
    receipt.exit_code === exit &&
    !receipt.refusal_code &&
    !receipt.message;
  /**
   * The one pod-mode terminal path. Recovery deletes only the recorded UID (or
   * proves the deterministic name absent) and then records a controller-observed
   * closure. A Kubernetes API error escapes to the next tick.
   */
  const finishPod = async (input: {
    exit_code?: number | null | undefined;
    reason: string;
    refusal_code?: string;
    stderr?: string | undefined;
    error?: unknown;
    /** Written for the user; everything else stays in the private diagnostic. */
    public_message?: string;
  }) => {
    const recovered = await recoverPreparationPod(config, unit);
    const expected = preparationExpectation();
    const code = input.refusal_code ?? 'PREPARATION_POD_FAILED';
    const userNext = userRefusals[code];
    const cause = controllerFailureCauseSchema.parse({
      code,
      message:
        (userNext && input.public_message
          ? controlStrippedText(input.public_message).slice(0, 512)
          : undefined) || 'Preparation failed before any trial could start.',
      next:
        userNext ??
        'Retry the execution. If it fails again, ask the server operator to read the controller diagnostics for this execution.',
    });
    const failure = {
      code,
      reason: input.reason,
      exitCode: input.exit_code,
      stderr: input.stderr,
      error: input.error,
    };
    if (!recovered.created) {
      const status = await failControllerPreparation(
        pool,
        scope,
        controllerPreparationNoStartSchema.parse({
          protocol: 'controller_preparation_no_start_v1',
          scope,
          host: recovered.host,
          launch: 'not_requested',
          preparation_resources_absent: true,
        }),
        expected,
        cause,
      );
      if (status === 'failed') {
        await reportPreparationFailure(config, scope, failure);
      }
      return;
    }
    const preparation = preparationPodFinishedSchema.parse({
      schema_version: 1,
      preparation_sha256: canonicalJson(toJsonValue(preparationOptionsFromRequest(request))).hash,
      exit_code: input.exit_code ?? null,
      ...(input.refusal_code ? { refusal_code: input.refusal_code } : {}),
      message: input.reason.slice(0, 1024),
    });
    const status = await failControllerPreparation(
      pool,
      scope,
      controllerPreparationStopSchema.parse({
        protocol: 'controller_preparation_stop_v1',
        scope,
        host: recovered.host,
        preparation,
      }),
      expected,
      cause,
    );
    if (status === 'failed') {
      await reportPreparationFailure(config, scope, failure);
    }
  };
  const publishAndCommit = async (
    preparation: z.infer<typeof portablePreparationResultSchema>,
    proof: z.infer<typeof controllerPreparationStopSchema>,
    podUid: string,
  ) => {
    const registry = async (operation: 'verify' | 'publish') => {
      const request = {
        operation,
        image_export: preparation.image_export,
        ...registryCredentials(config),
      };
      const reply = await runControllerRegistry(runtime, request, taskSignal);
      if (reply.code !== 0) {
        return null;
      }
      const published = preparedRegistryImageSchema.parse(parseJson(reply.stdout));
      if (published.config_digest !== preparation.image_export.image_id) {
        throw new Error('Registry image config differs from the verified preparation archive.');
      }
      return published;
    };
    const readPodWork = async () => {
      const current = await readControllerActionWork(pool, scope);
      if (
        current.prepared_image ||
        current.controller_action.phase !== 'preparation' ||
        current.controller_action.state === 'finished'
      ) {
        return null;
      }
      return current;
    };
    const refreshPodProof = async (uid: string) => {
      // Registry work can outlast the initial stop proof's freshness window.
      const observed = await recoverPreparationPod(config, unit);
      if (!observed.created || observed.host.uid !== uid || 'replacement_uid' in observed.host) {
        throw new Error('Recovered preparation pod identity changed during registry work.');
      }
      return controllerPreparationStopSchema.parse({ ...proof, host: observed.host });
    };
    let current = await readPodWork();
    if (!current) {
      return;
    }
    if (current.cancelled) {
      await failControllerPreparation(pool, scope, proof, preparationExpectation());
      return;
    }
    await validateBuilderArchive(runtime, unit, directory, podUid, preparation, taskSignal);
    let published = await registry('verify');
    if (!published) {
      // Read after verify so an observed cancellation can close the action
      // before starting a publication.
      current = await readPodWork();
      if (!current) {
        return;
      }
      if (current.cancelled) {
        await failControllerPreparation(
          pool,
          scope,
          await refreshPodProof(podUid),
          preparationExpectation(),
        );
        return;
      }
      if (current.organization_live) {
        if (await optionalControllerFact(publishRequestedPath, publishRequestedSchema)) {
          throw new Error('The previous preparation publication could not be verified.');
        }
        await saveControllerFact(
          publishRequestedPath,
          publishRequestedSchema.parse({
            ...issuedValue,
            grant: randomUUID(),
            archive_sha256: preparation.image_export.archive_sha256,
          }),
        );
        const latest = await readPodWork();
        if (!latest) {
          return;
        }
        if (latest.cancelled) {
          await failControllerPreparation(
            pool,
            scope,
            await refreshPodProof(podUid),
            preparationExpectation(),
          );
          return;
        }
        if (!latest.organization_live) {
          throw new Error('Preparation organization is no longer active.');
        }
        published = await registry('publish');
      }
    }
    if (!published) {
      throw new Error(
        'Frozen preparation image is not completely verified in the private registry.',
      );
    }
    const saved = controllerPreparedImageSchema.parse({
      protocol: 'controller_prepared_image_v1',
      artifact_sha256: action.artifact_sha256,
      preparation,
      registry: published,
    });
    const commitProof = await refreshPodProof(podUid);
    const latest = await readPodWork();
    if (!latest) {
      return;
    }
    if (latest.cancelled) {
      await failControllerPreparation(pool, scope, commitProof, preparationExpectation());
      return;
    }
    await saveControllerFact(join(directory, 'prepared-image.json'), saved);
    const committed = await commitControllerPreparation(
      pool,
      scope,
      saved,
      commitProof,
      preparationExpectation(),
    );
    if (committed === 'cancelled') {
      return;
    }
    console.log(
      JSON.stringify({
        event: 'controller_preparation_finished',
        execution_id: scope.execution_id,
        image: published.image,
      }),
    );
  };
  try {
    issued = await optionalControllerFact(issuedPath, preparationIssuedSchema);
    if (
      issued &&
      canonicalJson(toJsonValue(issued)).hash !== canonicalJson(toJsonValue(issuedValue)).hash
    ) {
      throw new Error('Preparation launch marker differs from its original ownership.');
    }
    if (!issued && work.controller_action.state === 'claimed' && work.eligible) {
      await stageControllerInputs(store, config.S3_BUCKET, scope, work.input_manifest, taskSignal);
      taskSignal.throwIfAborted();
      if (
        await requestControllerPreparation(
          pool,
          scope,
          canonicalJson(toJsonValue(invocation)).hash,
          claimedCredentials?.policy,
        )
      ) {
        await saveControllerFact(issuedPath, issuedValue);
        issued = issuedValue;
        launched = await runBuilderPreparation(
          runtime,
          {
            unit,
            directory,
            scope,
            options: preparationOptionsFromRequest(request),
            evalConfig: work.config,
            inputManifest: work.input_manifest,
          },
          taskSignal,
        );
        await saveControllerFact(join(directory, 'prepare-exit.json'), { code: launched.code });
      }
    }
    if (!issued) {
      // A crash between the external request and its durable marker, or an
      // ineligible claim, still proves the pod name absent before it closes.
      await finishPod({
        reason:
          'Preparation did not record a launch marker; the deterministic coordinator pod name is absent.',
        refusal_code: 'PREPARATION_POD_NOT_LAUNCHED',
      });
      return;
    }
    if (!launched) {
      // A restart lost the in-memory coordinator result. Resume only from what
      // the controller itself captured before the crash: its observed exit and
      // the parsed coordinator result. The pod's own files are never re-read.
      const transferred = await readBuilderExport(directory);
      const recordedExit = await optionalControllerFact(
        join(directory, 'prepare-exit.json'),
        controllerPreparationExitSchema,
      );
      const transferredReceipt = transferred?.preparation.stopped;
      recordedExitCode = recordedExit ? recordedExit.code : transferredReceipt?.exit_code;
      const recorded = transferred
        ? controllerPreparationObservationSchema.parse({
            outcome: 'prepared',
            preparation: transferred.preparation,
          })
        : await optionalControllerFact(
            join(directory, 'observed.json'),
            controllerPreparationObservationSchema,
          );
      const receipt = recorded?.outcome === 'prepared' ? recorded.preparation.stopped : null;
      if (
        transferred &&
        recorded?.outcome === 'prepared' &&
        cleanPodReceipt(receipt, recordedExitCode)
      ) {
        const recovered = await recoverPreparationPod(config, unit);
        // Only the pod the controller recorded may prove this preparation
        // stopped: a recorded creation, with no other UID at its name.
        if (recovered.created && !('replacement_uid' in recovered.host)) {
          const proof = controllerPreparationStopSchema.parse({
            protocol: 'controller_preparation_stop_v1',
            scope,
            host: recovered.host,
            preparation: receipt,
          });
          // The same registry verify/publish and B2b-1 pod commit as a live
          // run; verify is idempotent, so a crash after publish re-checks it.
          await publishAndCommit(recorded.preparation, proof, recovered.host.uid);
          return;
        }
      }
      // Nothing durable proves a clean result and its verified export: close
      // terminal with the recorded exit and never commit.
      await finishPod({
        exit_code: recordedExitCode,
        reason:
          'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
        refusal_code: 'PREPARATION_POD_RECOVERED',
      });
      return;
    }
    let reason: string;
    let refusal_code: string | undefined;
    let observed: z.infer<typeof controllerPreparationObservationSchema> | undefined;
    try {
      observed = controllerPreparationObservationSchema.parse(parseJson(launched.stdout));
    } catch {
      // Empty or invalid stdout is handled as a failed coordinator result.
    }
    if (observed) {
      // Capture the coordinator result before any publish. A restart resumes
      // from this controller-owned record, never from the pod's own files.
      await saveControllerFact(join(directory, 'observed.json'), observed);
    }
    if (observed?.outcome === 'prepared') {
      const receipt = observed.preparation.stopped;
      if (cleanPodReceipt(receipt, launched.code)) {
        // The coordinator produced its image; the controller proves the pod
        // stop by UID, publishes the export and commits the pod receipt.
        const recovered = await recoverPreparationPod(config, unit);
        if (!recovered.created) {
          throw new Error(
            'Pod preparation returned an image without its recorded coordinator pod.',
          );
        }
        if ('replacement_uid' in recovered.host) {
          throw new Error('A replacement pod was observed at the recorded coordinator pod name.');
        }
        await publishAndCommit(
          observed.preparation,
          controllerPreparationStopSchema.parse({
            protocol: 'controller_preparation_stop_v1',
            scope,
            host: recovered.host,
            preparation: receipt,
          }),
          recovered.host.uid,
        );
        return;
      }
      const { stopped } = observed.preparation;
      refusal_code = stopped.refusal_code ?? 'PREPARATION_POD_EXIT_MISMATCH';
      reason =
        stopped.message ?? `Pod preparation reported prepared with exit ${String(launched.code)}.`;
    } else if (observed?.outcome === 'failed' && 'pod' in observed) {
      refusal_code = observed.pod.refusal_code;
      reason =
        observed.pod.message ??
        `Pod preparation refused${refusal_code ? ` with ${refusal_code}` : ''}.`;
      if (launched.code !== 0) {
        reason += ` Coordinator exited ${String(launched.code)}.`;
      }
    } else if (observed) {
      refusal_code = 'PREPARATION_POD_OUTCOME_UNEXPECTED';
      reason = `Pod preparation returned an unexpected ${observed.outcome} result (exit ${String(launched.code)}).`;
    } else {
      refusal_code = 'PREPARATION_POD_RESULT_MISSING';
      reason = `Pod preparation coordinator exited ${String(launched.code)} without a valid result.`;
    }
    if (launched.stderr.trim()) {
      reason += ` ${launched.stderr.trim().slice(0, 512)}`;
    }
    // The coordinator pod is already deleted by UID, so recovery is the stop
    // proof. Never throw past a deleted pod.
    await finishPod({
      exit_code: launched.code,
      reason,
      stderr: launched.stderr,
      ...(refusal_code ? { refusal_code } : {}),
    });
  } catch (error) {
    if (issued) {
      try {
        // Close only after proving the UID-owned preparation pods stopped.
        await finishPod({
          exit_code: launched?.code ?? recordedExitCode,
          reason: `Pod-mode preparation did not complete: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
          refusal_code:
            error instanceof ChildPodError && error.code in userRefusals
              ? error.code
              : 'PREPARATION_POD_FAILED',
          ...(error instanceof ChildPodError ? { public_message: error.message } : {}),
          stderr: launched?.stderr,
          error,
        });
        return;
      } catch (recoveryError) {
        await markControllerActionUncertain(pool, scope);
        throw recoveryError;
      }
    }
    await markControllerActionUncertain(pool, scope);
    throw error;
  } finally {
    lifetime.abort();
    await heartbeat;
  }
};
