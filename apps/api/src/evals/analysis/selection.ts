import type { z } from 'zod';
import { ApiError, canonicalJson, sameJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  analysisInputLimits,
  analysisSourceIdentity,
  controllerActionClaimSchema,
  controllerResultPageSchema,
  controllerSavedTrialCheckpointSchema,
  controllerTrialCheckpointSchema,
} from '@malm/eval-contracts';
import type {
  analysisInventorySchema,
  checkpointFileSchema,
  checkpointReferenceSchema,
  controllerResultEntrySchema,
} from '@malm/eval-contracts';
import { controllerReportKey } from '../executions/controller/actions/report.ts';
import { trialCaptureKey, trialCapturePrefix } from '../executions/controller/capture/verify.ts';
import { capturePrefix } from '../execution-workers/evidence/allocation.ts';
import { controllerSavedKey, readControllerSavedMetadata } from '../results/controller-saved.ts';
import type { AnalysisStoredSource } from './analysis.schema.ts';

type Source = AnalysisStoredSource;
type Entry = z.infer<typeof controllerResultEntrySchema>;
type File = z.infer<typeof checkpointFileSchema>;
type Reference = z.infer<typeof checkpointReferenceSchema>;

export type AnalysisSelectedTrial = {
  entry: Entry;
  source: z.infer<typeof controllerTrialCheckpointSchema>;
  baseline: z.infer<typeof controllerSavedTrialCheckpointSchema> | null;
  files: File[];
  prefix: string;
};

export const analysisInventoryErrorMessage = {
  invalid: 'Retained analysis attempts, pages or checkpoints do not match the finalized source.',
  noCaptured:
    'No captured attempts are available for analysis. Retain at least one captured attempt before requesting analysis.',
  tooLarge:
    'Retained analysis input exceeds 500 selected attempts or 128 MiB. No partial input is accepted.',
} as const;

const invalid = () =>
  new ApiError(409, 'ANALYSIS_SELECTION_INVALID', analysisInventoryErrorMessage.invalid);
const noCaptured = () =>
  new ApiError(409, 'ANALYSIS_SELECTION_INVALID', analysisInventoryErrorMessage.noCaptured);
const tooLarge = () =>
  new ApiError(409, 'ANALYSIS_SELECTION_TOO_LARGE', analysisInventoryErrorMessage.tooLarge);

export const analysisRuntimeUnavailableMessage =
  'Analysis could not start: the sealed runtime this analysis was pinned to is missing or failed verification on the controller. No model was launched. Start a new analysis after the server is updated.';

const knownPreparationFailureCodes = new Set([
  'ANALYSIS_SOURCE_STALE',
  'ANALYSIS_SELECTION_INVALID',
  'ANALYSIS_SELECTION_TOO_LARGE',
]);

/**
 * Known admission/staging failures keep their stable code and actionable message on the analysis
 * row. Unknown errors use the generic preparation message so internal details stay private.
 */
export const analysisPreparationMessage = (error: unknown) =>
  error instanceof ApiError && knownPreparationFailureCodes.has(error.code)
    ? `${error.code}: ${error.message}`
    : 'Analysis preparation failed; no model was launched. Inspect the retained controller diagnostics.';

/**
 * A finalized report renders its own HTML under each captured trial's results directory. The
 * analyst never reads that derived copy; excluding it avoids counting the same report once per
 * attempt. All other captured files remain in the selected inventory.
 */
const derivedReportHtml = (file: File) =>
  /^results\/revisions\/[^/]+\/report\.html$/u.test(file.path);

const codePointOrder = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const orderedFiles = (files: readonly File[]) =>
  files
    .filter((file) => !derivedReportHtml(file))
    .toSorted((left, right) => codePointOrder(left.path, right.path));

export const analysisInventoryDigest = (
  trials: readonly AnalysisSelectedTrial[],
  unavailable: readonly Entry[],
) =>
  canonicalJson(
    toJsonValue({
      trials: trials.map((trial) => ({
        trial_id: trial.entry.trial_id,
        attempt: trial.entry.attempt,
        checkpoint_sha256: trial.entry.checkpoint?.sha256 ?? null,
        grading_checkpoint_sha256: trial.entry.grading_revision?.checkpoint.sha256 ?? null,
        files: trial.files.map((file) => ({
          path: file.path,
          bytes: file.bytes,
          sha256: file.sha256,
        })),
      })),
      unavailable: unavailable.map((entry) => ({
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        ordinal: entry.ordinal,
      })),
    }),
  ).hash;

export type AnalysisSelection = {
  inventory: z.infer<typeof analysisInventorySchema>;
  trials: AnalysisSelectedTrial[];
  unavailable: Entry[];
};

type Metadata = <S extends z.ZodType<object>>(ref: Reference, schema: S) => Promise<z.infer<S>>;

type Scope = { org_id: string; evaluation_id: string; execution_id: string };

const readMetadata =
  (
    store: ObjectStore,
    bucket: string,
    signal: AbortSignal,
    grant: (bytes: number, operations: number) => Promise<void>,
  ): Metadata =>
  async (ref, schema) => {
    await grant(ref.bytes, 1);
    return readControllerSavedMetadata(store, bucket, ref, schema, signal);
  };

/**
 * Verify one acknowledged captured attempt against its source scope, configuration and the exact
 * selected input/preparation. Shared by finalized result pages and frozen ready entries so a ready
 * source cannot accept a checkpoint that a finalized report would reject.
 */
const verifyTrial = async (
  metadata: Metadata,
  entry: Entry,
  ref: Reference,
  scope: Scope,
  configSha256: string,
  expected: { input_sha256: string; preparation_sha256: string | null } | null,
): Promise<{
  checkpoint: z.infer<typeof controllerTrialCheckpointSchema>;
  baseline: z.infer<typeof controllerSavedTrialCheckpointSchema> | null;
  files: File[];
}> => {
  const checkpoint = await metadata(ref, controllerTrialCheckpointSchema);
  if (
    ref.key !== trialCaptureKey(checkpoint, ref.sha256) ||
    checkpoint.org_id !== scope.org_id ||
    checkpoint.evaluation_id !== scope.evaluation_id ||
    checkpoint.execution_id !== scope.execution_id ||
    checkpoint.trial_id !== entry.trial_id ||
    checkpoint.attempt !== entry.attempt ||
    checkpoint.config_sha256 !== configSha256 ||
    (expected !== null &&
      (checkpoint.input_sha256 !== expected.input_sha256 ||
        checkpoint.preparation_sha256 !== expected.preparation_sha256)) ||
    !checkpoint.redaction_checked
  ) {
    throw invalid();
  }
  const revision = entry.grading_revision;
  const baseline = revision
    ? await metadata(revision.checkpoint, controllerSavedTrialCheckpointSchema)
    : null;
  if (
    baseline &&
    revision &&
    (revision.checkpoint.key !==
      controllerSavedKey(revision, entry.trial_id, entry.attempt, revision.checkpoint.sha256) ||
      !sameJson(baseline.source, checkpoint) ||
      !sameJson(baseline.source_checkpoint, ref) ||
      !sameJson(
        controllerActionClaimSchema.strip().parse(baseline),
        controllerActionClaimSchema.strip().parse(revision),
      ) ||
      baseline.attempt.grade === null ||
      baseline.files.find((file) => file.path === baseline.attempt.grade)?.sha256 !==
        revision.grade_sha256)
  ) {
    throw invalid();
  }
  return { checkpoint, baseline, files: orderedFiles(baseline?.files ?? checkpoint.files) };
};

const capturePrefixFor = (scope: Scope) =>
  capturePrefix({
    org_id: scope.org_id,
    evaluation_id: scope.evaluation_id,
    id: scope.execution_id,
  });

const selectedTrial = (
  entry: Entry,
  verified: Awaited<ReturnType<typeof verifyTrial>>,
  scope: Scope,
): AnalysisSelectedTrial => ({
  entry,
  source: verified.checkpoint,
  baseline: verified.baseline,
  files: verified.files,
  prefix: verified.baseline ? capturePrefixFor(scope) : trialCapturePrefix(verified.checkpoint),
});

/** Read and verify a frozen ready source: one entry per selected trial, no result pages. */
const selectReadyInventory = async (
  source: Extract<Source, { kind: 'ready' }>,
  metadata: Metadata,
): Promise<AnalysisSelection> => {
  const { selection } = source;
  if (
    selection.selected < 1 ||
    selection.selected !== selection.trials.length ||
    selection.selected !== source.entries.length
  ) {
    throw invalid();
  }
  if (source.entries.length > analysisInputLimits.attempts) {
    throw tooLarge();
  }
  const configSha256 = canonicalJson(toJsonValue(source.config)).hash;
  let expected: { input_sha256: string; preparation_sha256: string | null } | null = null;
  const trials: AnalysisSelectedTrial[] = [];
  let fileCount = 0;
  let totalBytes = 0;
  for (const entry of source.entries) {
    if (!entry.checkpoint) {
      throw invalid();
    }
    const verified = await verifyTrial(
      metadata,
      entry,
      entry.checkpoint,
      source.scope,
      configSha256,
      expected,
    );
    expected ??= {
      input_sha256: verified.checkpoint.input_sha256,
      preparation_sha256: verified.checkpoint.preparation_sha256,
    };
    totalBytes += verified.files.reduce((total, file) => total + file.bytes, 0);
    if (totalBytes > analysisInputLimits.bytes) {
      throw tooLarge();
    }
    fileCount += verified.files.length;
    trials.push(selectedTrial(entry, verified, source.scope));
  }
  if (!trials.length) {
    throw noCaptured();
  }
  return {
    inventory: {
      source_sha256: selection.sha256,
      captured_attempts: trials.length,
      unavailable_attempts: 0,
      files: fileCount,
      bytes: totalBytes,
      sha256: analysisInventoryDigest(trials, []),
      unavailable: [],
    },
    trials,
    unavailable: [],
  };
};

/**
 * Read and verify the current analysis source exactly once for preview and staging.
 * This performs metadata reads only. It never uploads, allocates a job or changes SQL state.
 */
export const selectAnalysisInventory = async (
  store: ObjectStore,
  bucket: string,
  source: Source,
  signal: AbortSignal,
  grant: (bytes: number, operations: number) => Promise<void> = () => Promise.resolve(),
): Promise<AnalysisSelection> => {
  const metadata = readMetadata(store, bucket, signal, grant);
  if ('kind' in source) {
    return selectReadyInventory(source, metadata);
  }
  const parent = source.manifest;
  if (parent.result_entries > analysisInputLimits.attempts) {
    throw tooLarge();
  }
  const scope = controllerActionClaimSchema.strip().parse(parent);
  const trials: AnalysisSelectedTrial[] = [];
  const unavailable: Entry[] = [];
  const seenPages = new Set<string>();
  const seenTrials = new Set<string>();
  let ref = parent.result_pages;
  let ordinal = -1;
  let fileCount = 0;
  let totalBytes = 0;
  while (ref) {
    if (
      seenPages.has(ref.sha256) ||
      ref.key !== controllerReportKey(scope, ref.sha256, 'page') ||
      seenPages.size >= analysisInputLimits.attempts
    ) {
      throw invalid();
    }
    seenPages.add(ref.sha256);
    const page = await metadata(ref, controllerResultPageSchema);
    if (
      !sameJson(controllerActionClaimSchema.strip().parse(page), scope) ||
      page.selection_sha256 !== parent.selection_sha256
    ) {
      throw invalid();
    }
    for (const entry of page.entries) {
      if (
        entry.ordinal <= ordinal ||
        seenTrials.has(entry.trial_id) ||
        seenTrials.size >= analysisInputLimits.attempts
      ) {
        throw invalid();
      }
      ordinal = entry.ordinal;
      seenTrials.add(entry.trial_id);
      if (!entry.checkpoint) {
        unavailable.push(entry);
        continue;
      }
      const verified = await verifyTrial(
        metadata,
        entry,
        entry.checkpoint,
        scope,
        parent.config_sha256,
        { input_sha256: parent.input_sha256, preparation_sha256: parent.preparation_sha256 },
      );
      totalBytes += verified.files.reduce((total, file) => total + file.bytes, 0);
      if (totalBytes > analysisInputLimits.bytes) {
        throw tooLarge();
      }
      fileCount += verified.files.length;
      trials.push(selectedTrial(entry, verified, scope));
    }
    ref = page.next;
  }
  if (trials.length + unavailable.length !== parent.result_entries) {
    throw invalid();
  }
  if (!trials.length) {
    throw noCaptured();
  }
  return {
    inventory: {
      source_sha256: analysisSourceIdentity(source).sha256,
      captured_attempts: trials.length,
      unavailable_attempts: unavailable.length,
      files: fileCount,
      bytes: totalBytes,
      sha256: analysisInventoryDigest(trials, unavailable),
      unavailable: unavailable.map((entry) => ({
        trial_id: entry.trial_id,
        attempt: entry.attempt,
        ordinal: entry.ordinal,
        status: entry.status,
      })),
    },
    trials,
    unavailable,
  };
};
