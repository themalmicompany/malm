import { chmod, chown, lstat, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseJson } from '@malm/contracts';
import { resolvePublicDestination } from '@malm/http-client/public-destination';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_ENDPOINT,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_PROJECT,
  MTEST_TEAM,
  linearObservationInvocationSchema,
  linearObservationReceiptSchema,
  linearObservationReplySchema,
  linearObservationRequestSchema,
  linearObservationUnresolvedSchema,
  type LinearObservationErrorCode,
  type LinearObservationGeneration,
  type LinearObservationPhase,
  type LinearObservationReceipt,
  type LinearObservationReply,
  type LinearObservationRequest,
  type LinearObservationUnresolved,
} from '@malm/eval-contracts';
import { pinnedControllerRuntime, retainedControllerRuntime } from './release.ts';
import { runBoundedChild } from './runtime/child.ts';
import {
  linearObservationAbortedSchema,
  linearObservationChildFailureSchema,
  linearObservationExitSchema,
} from './observation.schema.ts';
import { optionalControllerFact, readControllerFact, saveControllerFact } from './state.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { errorCode } from '@malm/os-compat';

export class LinearObservationError extends Error {
  readonly code: LinearObservationErrorCode;

  constructor(code: LinearObservationErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options);
    this.code = code;
  }
}

/** The request is the durable phase identity; a receipt is scoped to it by generation and identity. */
export const observationRequestPath = (
  directory: string,
  phase: LinearObservationPhase,
  generation: LinearObservationGeneration,
) => join(directory, `observation-${phase}-${String(generation)}.json`);

/** The inspector writes nothing; its pod workspace is only a bounded emptyDir. */
const observationChildDiskMiB = 16;
export const observationReceiptPath = (
  directory: string,
  phase: LinearObservationPhase,
  generation: LinearObservationGeneration,
  identity: string,
) => join(directory, `observation-${phase}-${String(generation)}-${identity}.json`);
export const observationExitPath = (directory: string, identity: string) =>
  join(directory, `observation-exit-${identity}.json`);
export const observationUnresolvedPath = (directory: string, phase: LinearObservationPhase) =>
  join(directory, `observation-${phase}-unresolved.json`);
export const observationAbortedPath = (
  directory: string,
  phase: LinearObservationPhase,
  generation: LinearObservationGeneration,
  identity: string,
) => join(directory, `observation-${phase}-${String(generation)}-aborted-${identity}.json`);
const maxDiagnosticBytes = 64 * 1024;

/** Publish the receipt once; a later or different value at the same path is refused. */
export const saveLinearObservationReceipt = async (
  directory: string,
  receipt: LinearObservationReceipt,
) => {
  try {
    await saveControllerFact(
      observationReceiptPath(directory, receipt.phase, receipt.generation, receipt.identity),
      receipt,
    );
  } catch (error) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_CONFLICT',
      'The observation receipt could not be published immutably.',
      { cause: error },
    );
  }
};

export const optionalLinearObservationRequest = (
  directory: string,
  phase: LinearObservationPhase,
  generation: LinearObservationGeneration,
) =>
  optionalControllerFact(
    observationRequestPath(directory, phase, generation),
    linearObservationRequestSchema,
  );

/** Read back one attempt's receipt through the strict controller-fact path. */
export const readLinearObservationReceipt = (
  directory: string,
  phase: LinearObservationPhase,
  generation: LinearObservationGeneration,
  identity: string,
) =>
  readControllerFact(
    observationReceiptPath(directory, phase, generation, identity),
    linearObservationReceiptSchema,
  );

export const readLinearObservationUnresolved = (directory: string, phase: LinearObservationPhase) =>
  optionalControllerFact(
    observationUnresolvedPath(directory, phase),
    linearObservationUnresolvedSchema,
  );

export const readLinearObservationAborted = (
  directory: string,
  phase: LinearObservationPhase,
  generation: LinearObservationGeneration,
  identity: string,
) =>
  optionalControllerFact(
    observationAbortedPath(directory, phase, generation, identity),
    linearObservationAbortedSchema,
  );

/** List only the controller-owned observation facts in an attempt directory. */
export const listObservationFacts = async (directory: string) => {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return [];
    }
    throw error;
  }
  return entries.filter((name) => name.startsWith('observation-') && name.endsWith('.json'));
};

const readChildFailure = (stderr: string): LinearObservationErrorCode | undefined => {
  for (const line of stderr.trim().split('\n').reverse()) {
    try {
      const parsed = linearObservationChildFailureSchema.safeParse(parseJson(line));
      if (parsed.success) {
        return parsed.data.error;
      }
    } catch {
      /* A child diagnostic never changes controller authority. */
    }
  }
  return undefined;
};

const privateDirectory = async (path: string) => {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.()) {
    throw new Error('Observation directory is not privately owned.');
  }
  if (info.mode & 0o022) {
    throw new Error('Observation directory is writable by another user.');
  }
};

const ensureObservationDirectory = async (directory: string) => {
  await mkdir(directory, { recursive: true, mode: 0o750 });
  await privateDirectory(directory);
};

export type LinearObservationStopBinding = {
  capture_sha256: string;
  stop_proof_sha256: string;
  pod_identity_sha256: string;
  release_acknowledgement_sha256: string;
  stopped_at: string;
  released_at: string;
};

/**
 * Record one phase request immutably, then perform exactly one sealed read.
 * The request exists before any external call, so a restart can always tell a
 * lost read from an unattempted one. Nothing outside the request is trusted.
 */
export const observeLinearIssue = async (
  config: ExecutionControllerConfig,
  input: {
    directory: string;
    request: LinearObservationRequest;
    credential: string;
    binding?: LinearObservationStopBinding;
  },
  signal: AbortSignal,
) => {
  const request = linearObservationRequestSchema.parse(input.request);
  const binding = input.binding;
  if (request.phase === 'after' && !binding) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_CONFLICT',
      'A final observation requires its committed stop and release binding.',
    );
  }
  const token = input.credential;
  if (!token) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE',
      'The pinned Linear read connection has no credential value.',
    );
  }
  const resolved = await resolvePublicDestination(
    new URL(MTEST_LINEAR_ENDPOINT),
    signal,
    config.CONTROLLER_PROTECTED_ADDRESSES,
  ).catch((error) => {
    signal.throwIfAborted();
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_DESTINATION',
      'The pinned Linear destination could not be resolved publicly.',
      { cause: error },
    );
  });
  if (resolved.family !== 4) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_DESTINATION',
      'The pinned Linear destination is not a public IPv4 address.',
    );
  }
  const retained = await retainedControllerRuntime(config, input.directory);
  if (retained.CONTROLLER_RUNTIME_SHA256 !== request.artifact_sha256) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_CONFLICT',
      'The retained controller release differs from the pinned observation.',
    );
  }
  const { manifest } = await pinnedControllerRuntime(retained, retained.CONTROLLER_RUNTIME_SHA256);
  if (!manifest.files['dist/linear-inspector.js']) {
    throw new Error('This controller release has no sealed Linear inspector entry.');
  }
  const directory = input.directory;
  await ensureObservationDirectory(directory);
  // A shutdown before the request is written must not create one or consume a generation.
  signal.throwIfAborted();
  try {
    await saveControllerFact(
      observationRequestPath(directory, request.phase, request.generation),
      request,
    );
  } catch (error) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_CONFLICT',
      'The observation request could not be recorded immutably.',
      { cause: error },
    );
  }
  try {
    // A reused request identity must start from its own fresh scratch directory.
    const scratch = join(directory, `observation-scratch-${request.identity}-${randomUUID()}`);
    await mkdir(scratch, { mode: 0o700 });
    await privateDirectory(scratch);
    if (process.getuid?.() === 0) {
      await chmod(scratch, 0o700);
      await chown(scratch, 2000, 2000);
    }
    const invocation = linearObservationInvocationSchema.parse({
      protocol: 'linear_mtest_inspection_v1',
      issue_id: request.issue_id,
      expected_team: MTEST_TEAM,
      expected_project: MTEST_PROJECT,
      query_version: MTEST_LINEAR_QUERY_VERSION,
      address: resolved.address,
      read_token: token,
    });
    const child = await runBoundedChild(
      retained,
      {
        unit: 'malm-observe-' + request.identity.replaceAll('-', ''),
        directory: scratch,
        entry: 'linear-inspector.js',
        diskMiB: observationChildDiskMiB,
        invocation,
      },
      signal,
    );
    await saveControllerFact(
      observationExitPath(directory, request.identity),
      linearObservationExitSchema.parse({
        scope: request.scope,
        identity: request.identity,
        code: child.code,
        stderr: child.stderr.replaceAll(token, '[REDACTED]').slice(0, maxDiagnosticBytes),
      }),
    );
    if (child.code !== 0) {
      throw new LinearObservationError(
        readChildFailure(child.stderr) ?? 'LINEAR_OBSERVATION_TRANSPORT',
        'The sealed Linear inspector refused the observation.',
      );
    }
    let reply: LinearObservationReply;
    try {
      reply = linearObservationReplySchema.parse(parseJson(child.stdout.trim()));
    } catch (error) {
      throw new LinearObservationError(
        'LINEAR_OBSERVATION_TRANSPORT',
        'The sealed Linear inspector returned an invalid reply.',
        { cause: error },
      );
    }
    if (
      reply.issue.id !== request.issue_id ||
      reply.issue.team.id !== MTEST_TEAM.id ||
      reply.issue.team.key !== MTEST_TEAM.key ||
      !reply.issue.project ||
      reply.issue.project.id !== MTEST_PROJECT.id ||
      reply.issue.project.name !== MTEST_PROJECT.name ||
      reply.document_sha256 !== MTEST_LINEAR_DOCUMENT_SHA256
    ) {
      throw new LinearObservationError(
        'LINEAR_OBSERVATION_GRAPHQL',
        'The observation does not match the pinned fixture.',
      );
    }
    if (Math.abs(Date.now() - Date.parse(reply.observed_at)) > 60_000) {
      throw new LinearObservationError(
        'LINEAR_OBSERVATION_CONFLICT',
        'The observation clock is outside its allowed skew.',
      );
    }
    if (binding && Date.parse(reply.observed_at) < Date.parse(binding.stopped_at)) {
      throw new LinearObservationError(
        'LINEAR_OBSERVATION_CONFLICT',
        'The final observation predates the committed whole-pod stop.',
      );
    }
    const receipt = linearObservationReceiptSchema.parse({
      protocol: 'linear_mtest_observation_v2',
      phase: request.phase,
      generation: request.generation,
      scope: request.scope,
      identity: request.identity,
      issue_id: request.issue_id,
      query_version: request.query_version,
      document_sha256: request.document_sha256,
      source_sha256: request.source_sha256,
      config_sha256: request.config_sha256,
      artifact_sha256: request.artifact_sha256,
      destination: MTEST_LINEAR_ENDPOINT,
      observed_at: reply.observed_at,
      committed_at: new Date().toISOString(),
      issue: reply.issue,
      ...(binding
        ? {
            capture_sha256: binding.capture_sha256,
            stop_proof_sha256: binding.stop_proof_sha256,
            pod_identity_sha256: binding.pod_identity_sha256,
            release_acknowledgement_sha256: binding.release_acknowledgement_sha256,
            stopped_at: binding.stopped_at,
            released_at: binding.released_at,
          }
        : {}),
    });
    await saveLinearObservationReceipt(directory, receipt);
    return receipt;
  } catch (error) {
    // A shutdown abort after the request write is recorded so the next start
    // reuses this generation. A written exit fact marks a real child attempt.
    if (signal.aborted) {
      await saveControllerFact(
        observationAbortedPath(directory, request.phase, request.generation, request.identity),
        linearObservationAbortedSchema.parse({
          protocol: 'linear_mtest_observation_aborted_v1',
          phase: request.phase,
          generation: request.generation,
          scope: request.scope,
          identity: request.identity,
        }),
      );
    }
    throw error;
  }
};

/** Publish the terminal non-secret marker; later invocations refuse without another read. */
export const markLinearObservationUnresolved = async (
  directory: string,
  phase: LinearObservationPhase,
  scope: LinearObservationUnresolved['scope'],
  reason: LinearObservationUnresolved['reason'],
) => {
  const marker = linearObservationUnresolvedSchema.parse({
    protocol: 'linear_mtest_observation_unresolved_v1',
    phase,
    scope,
    reason,
    observed_at: new Date().toISOString(),
  });
  try {
    await saveControllerFact(observationUnresolvedPath(directory, phase), marker);
  } catch (error) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_CONFLICT',
      'The unresolved observation marker could not be recorded immutably.',
      { cause: error },
    );
  }
  return marker;
};
