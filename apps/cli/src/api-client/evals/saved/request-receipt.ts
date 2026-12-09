import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { z } from 'zod';
import { CliError } from '../../../errors.ts';
import { toJsonValue } from '@malm/contracts';
import {
  executionGradeRequestSchema,
  executionRenderRequestSchema,
  isControlCheckpoint,
  savedRequestHash,
  type workerControlCheckpointSchema,
} from '@malm/eval-contracts';
import { apiClientError } from '../../client.ts';
import { readLocalJson, writeLocalJson } from '../../files/local.ts';
import type { scopeFor } from '../setup/definition.ts';
import { jsonHash } from '../setup/definition.ts';
import type { loadEvidence } from '../results/context.ts';
import { unchanged } from '../results/context.ts';
import { isControllerCheckpoint, selectControllerTrials } from '../results/controller.ts';
import type { savedActionOptionsSchema } from './saved.schema.ts';
import { savedActionReceiptSchema } from './saved.schema.ts';

export type SavedAction = 'grade' | 'rerun' | 'render' | 'judge';

type Evidence = Awaited<ReturnType<typeof loadEvidence>>;
type Manifest = NonNullable<Evidence['manifest']>;

/** One parsed saved-action request and the account scope it is bound to. */
export type SavedRequest = {
  action: SavedAction;
  errorPrefix: ReturnType<typeof savedErrorPrefix>;
  options: z.infer<typeof savedActionOptionsSchema>;
  binding: ReturnType<typeof scopeFor>;
  scope: { orgId: string; evaluationId: string; executionId: string };
  signal: AbortSignal;
};

type SavedBaseline = {
  context: Evidence;
  manifest: Exclude<Manifest, z.infer<typeof workerControlCheckpointSchema>>;
  hash: string;
};

export const savedErrorPrefix = (
  action: SavedAction,
): 'JUDGING' | 'GRADING' | 'RENDERING' | 'RERUN' =>
  action === 'judge'
    ? 'JUDGING'
    : action === 'grade'
      ? 'GRADING'
      : action === 'render'
        ? 'RENDERING'
        : 'RERUN';

const receiptFolder = (action: SavedAction) =>
  action === 'judge'
    ? 'judging'
    : action === 'grade'
      ? 'grading'
      : action === 'render'
        ? 'rendering'
        : 'reruns';

/** Reads and checks a receipt so a resumed request replays exactly the saved scope. */
export const resumeSavedReceipt = async (saved: SavedRequest, resume: string) => {
  const { action, options, binding } = saved;
  const receiptPath = resolve(resume);
  const receipt = await readLocalJson(receiptPath, savedActionReceiptSchema);
  if (
    receipt.action !== action ||
    receipt.evaluation_id !== options.evaluation ||
    receipt.execution_id !== options.execution ||
    jsonHash(binding) !==
      jsonHash({
        origin: receipt.origin,
        profile: receipt.profile,
        organization_id: receipt.organization_id,
      }) ||
    receipt.request_sha256 !== savedRequestHash(action, saved.scope, receipt.request)
  ) {
    throw apiClientError(
      `${saved.errorPrefix}_SCOPE_INVALID`,
      'The saved action receipt does not match this account, origin, execution or saved request.',
    );
  }
  return { receipt, receiptPath };
};

const unknownControllerManifest = (manifest: Manifest | null | undefined) =>
  manifest && isControllerCheckpoint(manifest) && manifest.status === 'unknown';

/** Judge and rerun may name trials of an unknown controller execution explicitly. */
const selectsUnknownTrials = (saved: SavedRequest, context: Evidence) =>
  (saved.action === 'judge' || saved.action === 'rerun') &&
  saved.options.trial.length > 0 &&
  context.current &&
  context.execution.status === 'unknown' &&
  unknownControllerManifest(context.manifest);

const finalized = (status: string) => ['completed', 'failed', 'cancelled'].includes(status);

const attemptsRunning = (manifest: Manifest) =>
  'attempts' in manifest &&
  manifest.attempts.some((attempt) => ['queued', 'running'].includes(attempt.status));

const baselineUnavailable = (saved: SavedRequest) => {
  const message =
    'Saved actions require a finalized execution and its verified saved native evidence.';
  return saved.action === 'rerun'
    ? new CliError({
        code: 'RERUN_BASELINE_UNAVAILABLE',
        message,
        hint: 'This execution cannot be rerun. Start a new execution with `malm eval execute`.',
      })
    : apiClientError(`${saved.errorPrefix}_BASELINE_UNAVAILABLE`, message);
};

const baselineFinalized = (
  saved: SavedRequest,
  context: Evidence,
  manifest: SavedBaseline['manifest'],
) =>
  selectsUnknownTrials(saved, context) ||
  (finalized(context.execution.status) && finalized(manifest.status));

const savedBaseline = (saved: SavedRequest, context: Evidence | null): SavedBaseline => {
  const manifest = context?.manifest;
  if (
    !context ||
    !manifest ||
    !context.hash ||
    isControlCheckpoint(manifest) ||
    !baselineFinalized(saved, context, manifest) ||
    attemptsRunning(manifest)
  ) {
    throw baselineUnavailable(saved);
  }
  return { context, manifest, hash: context.hash };
};

const selectedTrials = async (saved: SavedRequest, baseline: SavedBaseline) => {
  const { action, options } = saved;
  const { context, manifest } = baseline;
  if (action === 'render' && (options.trial.length || !manifest.redaction_checked)) {
    throw apiClientError(
      'RENDERING_SELECTION_INVALID',
      'Render the complete verified sanitized checkpoint without --trial.',
    );
  }
  const attempts = isControllerCheckpoint(manifest)
    ? action === 'render'
      ? []
      : await selectControllerTrials({
          context,
          manifest,
          ids: options.trial,
          signal: saved.signal,
          rerun: action === 'rerun',
        })
    : manifest.attempts;
  if (
    new Set(options.trial).size !== options.trial.length ||
    options.trial.some((id) => !attempts.some((attempt) => attempt.trial_id === id))
  ) {
    throw apiClientError(
      `${saved.errorPrefix}_SELECTION_INVALID`,
      'Select unique trial IDs from the verified checkpoint.',
    );
  }
  return attempts
    .filter((attempt) => !options.trial.length || options.trial.includes(attempt.trial_id))
    .map(({ trial_id, attempt }) => ({ trial_id, attempt }))
    .sort((a, b) => a.trial_id.localeCompare(b.trial_id));
};

type SelectedTrials = Awaited<ReturnType<typeof selectedTrials>>;

const dryRun = (saved: SavedRequest, baseline: SavedBaseline, trials: SelectedTrials) => {
  const { action, options } = saved;
  const { manifest } = baseline;
  return {
    dry_run: true,
    organization_id: saved.binding.organization_id,
    evaluation_id: options.evaluation,
    execution_id: options.execution,
    baseline_sha256: baseline.hash,
    expected_revision: baseline.context.execution.work_request.action_revision,
    trials,
    ...(action !== 'rerun'
      ? {
          model_calls:
            action === 'judge' ? ('protocol' in manifest ? null : 16 * trials.length) : 0,
          task_reruns: false,
          report_redaction_checked: manifest.redaction_checked === true,
        }
      : { task_reruns: true }),
  };
};

const writeNewReceipt = async (
  saved: SavedRequest,
  baseline: SavedBaseline,
  trials: SelectedTrials,
) => {
  const { action, options } = saved;
  const request = (
    action === 'render' ? executionRenderRequestSchema : executionGradeRequestSchema
  ).parse({
    request_id: randomUUID(),
    expected_revision: baseline.context.execution.work_request.action_revision,
    baseline_sha256: baseline.hash,
    trials,
  });
  const receipt = savedActionReceiptSchema.parse({
    schema_version: 1,
    action,
    ...saved.binding,
    evaluation_id: options.evaluation,
    execution_id: options.execution,
    request,
    request_sha256: savedRequestHash(action, saved.scope, request),
    created_at: new Date().toISOString(),
  });
  const receiptPath = resolve(
    options.receipt ??
      join(
        process.env['MALM_HOME'] ?? join(homedir(), '.malm'),
        'receipts',
        receiptFolder(action),
        `${request.request_id}.json`,
      ),
  );
  await writeLocalJson(receiptPath, toJsonValue(receipt), true);
  return { receipt, receiptPath };
};

/** Checks the verified baseline and selection, then previews it or records a new receipt. */
export const prepareSavedReceipt = async (saved: SavedRequest, context: Evidence | null) => {
  const baseline = savedBaseline(saved, context);
  const trials = await selectedTrials(saved, baseline);
  await unchanged(baseline.context, saved.signal);
  if (saved.options.dryRun) {
    return dryRun(saved, baseline, trials);
  }
  return writeNewReceipt(saved, baseline, trials);
};
