import { chmod, chown, lstat, mkdir } from 'node:fs/promises';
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
  linearObservationReplySchema,
  linearObservationRequestSchema,
  type LinearObservationErrorCode,
  type LinearObservationReply,
  type LinearObservationRequest,
} from '@malm/eval-contracts';
import { pinnedControllerRuntime, retainedControllerRuntime } from './release.ts';
import { runBoundedChild } from './runtime/child.ts';
import {
  linearObservationChildFailureSchema,
  linearObservationExitSchema,
} from './observation.schema.ts';
import { saveControllerFact } from './state.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import {
  LinearObservationError,
  observationExitPath,
  observationReceipt,
  recordObservationAborted,
  recordObservationRequest,
  saveLinearObservationReceipt,
  type LinearObservationStopBinding,
} from './observation.ts';

/** The inspector writes nothing; its pod workspace is only a bounded emptyDir. */
const observationChildDiskMiB = 16;
const maxDiagnosticBytes = 64 * 1024;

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

const resolveObservationAddress = async (
  config: ExecutionControllerConfig,
  signal: AbortSignal,
) => {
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
  return resolved.address;
};

const retainedObservationRuntime = async (
  config: ExecutionControllerConfig,
  directory: string,
  request: LinearObservationRequest,
) => {
  const retained = await retainedControllerRuntime(config, directory);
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
  return retained;
};

/** A reused request identity must start from its own fresh scratch directory. */
const createObservationScratch = async (directory: string, identity: string) => {
  const scratch = join(directory, `observation-scratch-${identity}-${randomUUID()}`);
  await mkdir(scratch, { mode: 0o700 });
  await privateDirectory(scratch);
  if (process.getuid?.() === 0) {
    await chmod(scratch, 0o700);
    await chown(scratch, 2000, 2000);
  }
  return scratch;
};

type ObservationInspectorCall = {
  retained: Awaited<ReturnType<typeof retainedControllerRuntime>>;
  directory: string;
  request: LinearObservationRequest;
  address: string;
  token: string;
};

/** Run the sealed inspector once, record its exit, and parse its reply. */
const runObservationInspector = async (
  { retained, directory, request, address, token }: ObservationInspectorCall,
  signal: AbortSignal,
) => {
  const scratch = await createObservationScratch(directory, request.identity);
  const invocation = linearObservationInvocationSchema.parse({
    protocol: 'linear_mtest_inspection_v1',
    issue_id: request.issue_id,
    expected_team: MTEST_TEAM,
    expected_project: MTEST_PROJECT,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    address,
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
  return reply;
};

const replyDiffersFromFixture = (
  reply: LinearObservationReply,
  request: LinearObservationRequest,
) =>
  reply.issue.id !== request.issue_id ||
  reply.issue.team.id !== MTEST_TEAM.id ||
  reply.issue.team.key !== MTEST_TEAM.key ||
  !reply.issue.project ||
  reply.issue.project.id !== MTEST_PROJECT.id ||
  reply.issue.project.name !== MTEST_PROJECT.name ||
  reply.document_sha256 !== MTEST_LINEAR_DOCUMENT_SHA256;

const assertObservationReply = (
  reply: LinearObservationReply,
  request: LinearObservationRequest,
  binding: LinearObservationStopBinding | undefined,
) => {
  if (replyDiffersFromFixture(reply, request)) {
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
  const address = await resolveObservationAddress(config, signal);
  const retained = await retainedObservationRuntime(config, input.directory, request);
  const directory = input.directory;
  await ensureObservationDirectory(directory);
  // A shutdown before the request is written must not create one or consume a generation.
  signal.throwIfAborted();
  await recordObservationRequest(directory, request);
  try {
    const reply = await runObservationInspector(
      { retained, directory, request, address, token },
      signal,
    );
    assertObservationReply(reply, request, binding);
    const receipt = observationReceipt(request, reply, binding);
    await saveLinearObservationReceipt(directory, receipt);
    return receipt;
  } catch (error) {
    // A shutdown abort after the request write is recorded so the next start
    // reuses this generation. A written exit fact marks a real child attempt.
    if (signal.aborted) {
      await recordObservationAborted(directory, request);
    }
    throw error;
  }
};
