import { join } from 'node:path';
import { canonicalJson, toJsonValue, parseJson } from '@malm/contracts';
import {
  computeCaptureDirectory,
  controllerComputeWorkspace,
  controllerCaptureInvocationSchema,
  controllerCaptureResultSchema,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import type { Database } from '../../../../database/connection.ts';
import { readControllerCaptureWork } from './work.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerRequestedFactSchema } from '../config.schema.ts';
import { optionalControllerFact, readControllerFact, saveControllerFact } from '../state.ts';
import { controllerAttemptDirectory } from '../runtime.ts';
import { runBoundedChild } from '../runtime/child.ts';
import { controllerRuntimeLocation } from '../runtime/paths.ts';
import {
  computeCollectionFailureSchema,
  readComputeCollectionFailure,
  controllerCaptureRequestedSchema,
  controllerCollectedCaptureSchema,
  controllerRuntimeExitSchema,
  runtimeExitConfirms,
} from './capture.schema.ts';
import { readCaptureOutcome } from './outcome.ts';
import { readControllerCaptureSecrets } from '../model.ts';
import { computeName } from '../runtime/compute-placement.ts';
import { computeAllocationSchema, computeCaptureExecSchema } from '../runtime/compute.schema.ts';
import { downloadComputeCapture } from './compute-download.ts';

/** Offline capture reads saved trial evidence; this entry cannot launch an agent. */
export const collectControllerCapture = async (
  config: ExecutionControllerConfig,
  pool: Database,
  scope: ControllerScope,
  signal: AbortSignal,
) => {
  const root = controllerAttemptDirectory(config, scope);
  const previous = await optionalControllerFact(
    join(root, 'capture-collected.json'),
    controllerCollectedCaptureSchema,
  );
  if (previous) {
    if (
      canonicalJson(toJsonValue(previous.scope)).hash !== canonicalJson(toJsonValue(scope)).hash ||
      previous.artifact_sha256 !== config.CONTROLLER_RUNTIME_SHA256 ||
      previous.result.directory !== join(root, 'capture', 'sealed')
    ) {
      throw new Error('Retained capture belongs to another scope or release.');
    }
    return previous.result;
  }
  const outcome = await readCaptureOutcome(config, pool, scope);
  const requested = await readControllerFact(
    join(root, 'runtime-requested.json'),
    controllerRequestedFactSchema,
  );
  const exited = await optionalControllerFact(
    join(root, 'runtime-exit.json'),
    controllerRuntimeExitSchema,
  );
  const runtime = controllerRuntimeLocation(
    config.CONTROLLER_STATE_DIRECTORY,
    scope,
    requested.runtime_group,
  );
  if (
    requested.compute_name &&
    requested.compute_name !== computeName(config, scope, requested.runtime_group)
  ) {
    throw new Error('Capture differs from its original compute runtime name.');
  }
  if (!requested.compute_name) {
    throw new Error('Capture requires its original compute runtime placement.');
  }
  const compute = await readControllerFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', requested.compute_name, 'placement.json'),
    computeAllocationSchema,
  );
  if (
    [outcome.scope, requested.scope, ...(exited ? [exited.scope] : [])].some(
      (saved) => canonicalJson(toJsonValue(saved)).hash !== canonicalJson(toJsonValue(scope)).hash,
    ) ||
    requested.artifact_sha256 !== config.CONTROLLER_RUNTIME_SHA256 ||
    (outcome.result.status !== 'unknown' &&
      !outcome.member_completion_sha256 &&
      !runtimeExitConfirms(exited, outcome.result.status)) ||
    requested.unit !== runtime.unit ||
    requested.runtime_directory !== runtime.directory ||
    outcome.directory !== join(controllerComputeWorkspace, 'run')
  ) {
    throw new Error('Capture requires the original acknowledged runtime outcome.');
  }
  const work = await readControllerCaptureWork(pool, scope);
  const directory = join(root, 'capture-runtime');
  const unit = 'malm-capture-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
  const redactions = requested.runtime_group
    ? await Promise.all(
        requested.runtime_group.map((member) =>
          readControllerCaptureSecrets(config, controllerAttemptDirectory(config, member), member),
        ),
      )
    : [await readControllerCaptureSecrets(config, root)];
  const durable = new Set(redactions.flatMap((entry) => entry.durable));
  const secrets = [
    ...new Set(redactions.flatMap(({ grant, durable }) => (grant ? [grant, ...durable] : durable))),
  ];
  const ephemeralSecrets = [
    ...new Set(redactions.flatMap(({ grant }) => (grant && !durable.has(grant) ? [grant] : []))),
  ];
  const invocation = controllerCaptureInvocationSchema.parse({
    protocol: 'controller_capture_v1',
    collection: {
      directory: outcome.directory,
      controller_directory: controllerComputeWorkspace,
      compute_workspace: true,
      ...(requested.runtime_group ? { runtime_group: requested.runtime_group } : {}),
      spool_directory: join(computeCaptureDirectory(scope), 'checkpoint'),
      identity: {
        ...scope,
        protocol: 'trial_capture_v1',
        owner_epoch: scope.controller_epoch,
        schema_version: 1,
        evaluation_id: work.evaluation_id,
        action_revision: work.work_request.action_revision,
        sequence: 1,
        status: outcome.result.status,
        config_sha256: canonicalJson(toJsonValue(work.config)).hash,
        preparation_sha256: canonicalJson(toJsonValue(work.candidate)).hash,
        input_sha256: work.input_manifest.sha256,
        release_hash: config.CONTROLLER_RUNTIME_SHA256,
      },
      selected_trials: [work.selected],
      secrets,
      ephemeral_secrets: ephemeralSecrets,
    },
  });
  const intent = controllerCaptureRequestedSchema.parse({
    scope,
    unit,
    artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    fingerprint: canonicalJson(toJsonValue(invocation)).hash,
  });
  const existing = await optionalControllerFact(
    join(root, 'capture-requested.json'),
    controllerCaptureRequestedSchema,
  );
  if (
    existing &&
    canonicalJson(toJsonValue(existing)).hash !== canonicalJson(toJsonValue(intent)).hash
  ) {
    throw new Error('Capture request changed after its durable intent.');
  }
  if (!existing) {
    await saveControllerFact(join(root, 'capture-requested.json'), intent);
  }
  const capture = 'capture-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
  const exec = await optionalControllerFact(
    join(
      config.CONTROLLER_STATE_DIRECTORY,
      'compute',
      compute.name,
      'captures',
      capture,
      'exec-requested.json',
    ),
    computeCaptureExecSchema,
  );
  const failurePath = join(root, 'compute-collection-failed.json');
  const knownFailure = await optionalControllerFact(failurePath, computeCollectionFailureSchema);
  if (knownFailure) {
    throw new Error(
      `Compute capture failed during ${knownFailure.phase} (${knownFailure.code}); retain its source and workspace.`,
    );
  }
  const exportCheckpoint = (digest?: string) =>
    downloadComputeCapture(config, compute, invocation.collection.identity, root, signal, digest);
  let captured = exec ? await exportCheckpoint() : null;
  if (!captured) {
    // Capture only reads the stopped runtime and atomically publishes its checkpoint.
    const child = await runBoundedChild(
      config,
      { unit, directory, entry: 'trial-capture.js', invocation, computeCapture: compute },
      signal,
    );
    if (child.code !== 0) {
      const failure = readComputeCollectionFailure(child.stderr);
      if (failure && failure.phase !== 'publish') {
        // Before publication, a confirmed collector error leaves no checkpoint to export.
        await saveControllerFact(failurePath, failure);
      }
      throw new Error(
        failure
          ? `Compute capture failed during ${failure.phase} (${failure.code}); retain its source and workspace.`
          : 'Compute capture failed; retain its source and workspace.',
      );
    }
    const produced = controllerCaptureResultSchema.parse(parseJson(child.stdout.trim()));
    if (produced.directory !== invocation.collection.spool_directory) {
      throw new Error('Compute capture returned a different spool.');
    }
    captured = await exportCheckpoint(produced.sha256);
    if (!captured) {
      throw new Error('Compute capture reported a checkpoint that could not be found.');
    }
  }
  await saveControllerFact(join(root, 'capture-collected.json'), {
    scope,
    artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    result: captured,
  });
  return captured;
};
