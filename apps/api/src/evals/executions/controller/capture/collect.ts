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
import type { ComputeAllocation } from '../runtime/compute.schema.ts';
import { downloadComputeCapture } from './compute-download.ts';

type CaptureSubject = { pool: Database; scope: ControllerScope };
type CaptureInvocation = ReturnType<typeof controllerCaptureInvocationSchema.parse>;
type CaptureCall = { root: string; signal: AbortSignal };

const scopeHash = (scope: ControllerScope) => canonicalJson(toJsonValue(scope)).hash;

const readRetainedCapture = async (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
  root: string,
) => {
  const previous = await optionalControllerFact(
    join(root, 'capture-collected.json'),
    controllerCollectedCaptureSchema,
  );
  if (
    previous &&
    (scopeHash(previous.scope) !== scopeHash(scope) ||
      previous.artifact_sha256 !== config.CONTROLLER_RUNTIME_SHA256 ||
      previous.result.directory !== join(root, 'capture', 'sealed'))
  ) {
    throw new Error('Retained capture belongs to another scope or release.');
  }
  return previous?.result;
};

const readComputeAllocation = async (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
  requested: ReturnType<typeof controllerRequestedFactSchema.parse>,
) => {
  if (
    requested.compute_name &&
    requested.compute_name !== computeName(config, scope, requested.runtime_group)
  ) {
    throw new Error('Capture differs from its original compute runtime name.');
  }
  if (!requested.compute_name) {
    throw new Error('Capture requires its original compute runtime placement.');
  }
  return readControllerFact(
    join(config.CONTROLLER_STATE_DIRECTORY, 'compute', requested.compute_name, 'placement.json'),
    computeAllocationSchema,
  );
};

const outcomeConfirmed = (
  outcome: Awaited<ReturnType<typeof readCaptureOutcome>>,
  exited: Parameters<typeof runtimeExitConfirms>[0],
) =>
  outcome.result.status === 'unknown' ||
  Boolean(outcome.member_completion_sha256) ||
  runtimeExitConfirms(exited, outcome.result.status);

/** The capture reads only the runtime whose outcome the controller acknowledged. */
const readAcknowledgedRuntime = async (
  config: ExecutionControllerConfig,
  { pool, scope }: CaptureSubject,
  root: string,
) => {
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
  const compute = await readComputeAllocation(config, scope, requested);
  if (
    [outcome.scope, requested.scope, ...(exited ? [exited.scope] : [])].some(
      (saved) => scopeHash(saved) !== scopeHash(scope),
    ) ||
    requested.artifact_sha256 !== config.CONTROLLER_RUNTIME_SHA256 ||
    !outcomeConfirmed(outcome, exited) ||
    requested.unit !== runtime.unit ||
    requested.runtime_directory !== runtime.directory ||
    outcome.directory !== join(controllerComputeWorkspace, 'run')
  ) {
    throw new Error('Capture requires the original acknowledged runtime outcome.');
  }
  return { outcome, requested, compute };
};

const readCaptureSecrets = async (
  config: ExecutionControllerConfig,
  root: string,
  group: ControllerScope[] | undefined,
) => {
  const redactions = group
    ? await Promise.all(
        group.map((member) =>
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
  return { secrets, ephemeralSecrets };
};

const buildCaptureInvocation = async (
  config: ExecutionControllerConfig,
  { pool, scope }: CaptureSubject,
  { root, runtime }: { root: string; runtime: Awaited<ReturnType<typeof readAcknowledgedRuntime>> },
) => {
  const { outcome, requested } = runtime;
  const work = await readControllerCaptureWork(pool, scope);
  const { secrets, ephemeralSecrets } = await readCaptureSecrets(
    config,
    root,
    requested.runtime_group,
  );
  return controllerCaptureInvocationSchema.parse({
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
};

/** Returns the saved intent, or undefined when this call recorded it first. */
const recordCaptureIntent = async (
  config: ExecutionControllerConfig,
  { scope, unit, root }: { scope: ControllerScope; unit: string; root: string },
  invocation: CaptureInvocation,
) => {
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
  return existing;
};

/** Capture only reads the stopped runtime and atomically publishes its checkpoint. */
const runCaptureCollector = async (
  config: ExecutionControllerConfig,
  input: {
    unit: string;
    directory: string;
    invocation: CaptureInvocation;
    compute: ComputeAllocation;
  },
  { root, signal }: CaptureCall,
) => {
  const { unit, directory, invocation, compute } = input;
  const child = await runBoundedChild(
    config,
    { unit, directory, entry: 'trial-capture.js', invocation, computeCapture: compute },
    signal,
  );
  if (child.code !== 0) {
    const failure = readComputeCollectionFailure(child.stderr);
    if (failure && failure.phase !== 'publish') {
      // Before publication, a confirmed collector error leaves no checkpoint to export.
      await saveControllerFact(join(root, 'compute-collection-failed.json'), failure);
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
  return produced.sha256;
};

const computeCaptureExec = (
  config: ExecutionControllerConfig,
  compute: ComputeAllocation,
  scope: ControllerScope,
) =>
  optionalControllerFact(
    join(
      config.CONTROLLER_STATE_DIRECTORY,
      'compute',
      compute.name,
      'captures',
      'capture-' + scopeHash(scope).slice(0, 32),
      'exec-requested.json',
    ),
    computeCaptureExecSchema,
  );

/** Offline capture reads saved trial evidence; this entry cannot launch an agent. */
export const collectControllerCapture = async (
  config: ExecutionControllerConfig,
  subject: CaptureSubject,
  signal: AbortSignal,
) => {
  const { scope } = subject;
  const root = controllerAttemptDirectory(config, scope);
  const previous = await readRetainedCapture(config, scope, root);
  if (previous) {
    return previous;
  }
  const runtime = await readAcknowledgedRuntime(config, subject, root);
  const { compute } = runtime;
  const invocation = await buildCaptureInvocation(config, subject, { root, runtime });
  const directory = join(root, 'capture-runtime');
  const unit = 'malm-capture-' + scopeHash(scope).slice(0, 32);
  await recordCaptureIntent(config, { scope, unit, root }, invocation);
  const exec = await computeCaptureExec(config, compute, scope);
  const knownFailure = await optionalControllerFact(
    join(root, 'compute-collection-failed.json'),
    computeCollectionFailureSchema,
  );
  if (knownFailure) {
    throw new Error(
      `Compute capture failed during ${knownFailure.phase} (${knownFailure.code}); retain its source and workspace.`,
    );
  }
  const exportCheckpoint = (digest?: string) =>
    downloadComputeCapture(config, compute, invocation.collection.identity, root, signal, digest);
  let captured = exec ? await exportCheckpoint() : null;
  if (!captured) {
    const digest = await runCaptureCollector(
      config,
      { unit, directory, invocation, compute },
      { root, signal },
    );
    captured = await exportCheckpoint(digest);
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
