import { dirname } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerTrialCheckpointSchema } from '@malm/eval-contracts';
import type { workerCheckpointSchema } from '@malm/eval-contracts';
import { durableDirectory } from '../journal.ts';
import { CaptureError, rawDiagnosticPolicySchema } from './capture.schema.ts';
import type { Collection, TrialCollection } from './capture.schema.ts';
import type { z } from 'zod';
import { digest, publishSpool, reader } from './files.ts';
import { inventory } from './inventory.ts';
import { captureAttempt } from './attempt.ts';
import type { CaptureContext, CapturePhase } from './attempt.ts';
import { captureExecution } from './execution-record.ts';
import { captureResultRevision } from './result-revision.ts';
import { captureScope } from './scope.ts';

type Checkpoint =
  z.infer<typeof workerCheckpointSchema> | z.infer<typeof controllerTrialCheckpointSchema>;
type Progress = { phase: CapturePhase; source?: Awaited<ReturnType<typeof reader>> };

/** Seals the manifest and publishes the spool under a fresh name; an existing spool is kept. */
const publish = async <T extends Checkpoint>(
  context: CaptureContext,
  schema: z.ZodType<T>,
  attempts: Awaited<ReturnType<typeof captureAttempt>>[],
) => {
  const { request, identity } = context.scope;
  const { execution, rawDiagnostics, ephemeral } = context.captured;
  const { files } = context;
  const manifest = schema.parse({
    ...identity,
    ...(execution.redaction_sha256 !== undefined && rawDiagnostics
      ? {
          redaction_checked: true,
          ephemeral_redaction_sha256: [...new Set(execution.redaction_sha256)]
            .filter((hash) => ephemeral.has(hash))
            .sort(),
        }
      : {}),
    attempts,
    files: [...files.files]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, body]) => ({ path, bytes: body.length, sha256: digest(body) })),
  });
  const serialized = Buffer.from(canonicalJson(toJsonValue(manifest)).bytes);
  if (serialized.length > 262144) {
    throw new CaptureError('TRIAL_CHECKPOINT_INCOMPLETE');
  }
  await durableDirectory(
    dirname(request.spool_directory),
    'controller_directory' in request ? dirname(request.spool_directory) : undefined,
  );
  await publishSpool(request.spool_directory, files.files, serialized);
  return {
    directory: request.spool_directory,
    manifest,
    sha256: digest(serialized),
    raw_diagnostics: rawDiagnosticPolicySchema.parse(
      rawDiagnostics ? 'included_when_available' : 'omitted_missing_redaction_values',
    ),
  };
};

const collectSteps = async <T extends Checkpoint>(
  input: Collection | TrialCollection,
  schema: z.ZodType<T>,
  progress: Progress,
) => {
  const scope = captureScope(input);
  progress.phase = 'execution';
  progress.source = await reader(scope.request.directory, scope.request.secrets);
  const files = inventory(progress.source);
  const captured = await captureExecution(scope, files);
  progress.phase = 'result';
  const result = await captureResultRevision(scope, files);
  const context: CaptureContext = { scope, files, captured, result, progress };
  const attempts = [];
  for (const selected of scope.request.selected_trials) {
    attempts.push(await captureAttempt(context, selected));
  }
  progress.phase = 'publish';
  return publish(context, schema, attempts);
};

const collectNativeCheckpoint = async <T extends Checkpoint>(
  input: Collection | TrialCollection,
  schema: z.ZodType<T>,
) => {
  const progress: Progress = { phase: 'invocation' };
  try {
    return await collectSteps(input, schema, progress);
  } catch (error) {
    throw new CaptureError(
      error instanceof CaptureError ? error.code : 'TRIAL_CHECKPOINT_INCOMPLETE',
      progress.phase,
    );
  } finally {
    await progress.source?.close();
  }
};

export const collectTrialCheckpoint = (input: TrialCollection) =>
  collectNativeCheckpoint(input, controllerTrialCheckpointSchema);
