import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerResultPageResponseSchema,
  nativeCheckpointLimits,
  trialSelectionBatch,
  trialSelectionIncludes,
  executionTrialPageSchema,
} from '@malm/eval-contracts';
import type { controllerExecutionCheckpointSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { apiClientError, requestApiJson } from '../../client.ts';
import type { loadEvidence } from './context.ts';

type Evidence = Awaited<ReturnType<typeof loadEvidence>>;
type ControllerManifest = z.infer<typeof controllerExecutionCheckpointSchema>;
type SelectionManifest = NonNullable<Evidence['execution']['selection_manifest']>;
type ResultPage = NonNullable<z.infer<typeof controllerResultPageResponseSchema>['page']>;

type ControllerSelection = {
  context: Evidence;
  manifest: ControllerManifest;
  ids: string[];
  signal: AbortSignal;
  rerun: boolean;
};

type ControllerPageRead = {
  context: Pick<Evidence, 'account' | 'root' | 'hash'>;
  manifest: ControllerManifest;
  reference: NonNullable<ControllerManifest['result_pages']>;
  baseline: string;
  signal: AbortSignal;
};

export type ControllerResultEntry = ResultPage['entries'][number];

export type ControllerDownload = {
  context: Pick<Evidence, 'account' | 'execution' | 'root' | 'hash'>;
  manifest: ControllerManifest;
  output: string;
  signal: AbortSignal;
};

/** A controller download with the running totals its trials add to. */
export type ControllerDownloadExecution = ControllerDownload & {
  tally: { files: number; bytes: number; checkpoints: number; gradingRevisions: number };
};

/** True for the paged controller checkpoint, whose trials live in result pages. */
export const isControllerCheckpoint = <T extends object>(
  manifest: T,
): manifest is Extract<T, ControllerManifest> =>
  'protocol' in manifest && manifest.protocol === 'controller_execution_checkpoint_v1';

/** True when a record names another organization, evaluation or execution than the checkpoint. */
export const executionDiffers = (
  record: Pick<ControllerManifest, 'org_id' | 'evaluation_id' | 'execution_id'>,
  manifest: ControllerManifest,
) =>
  record.org_id !== manifest.org_id ||
  record.evaluation_id !== manifest.evaluation_id ||
  record.execution_id !== manifest.execution_id;

/** An empty selection means every frozen trial, read in bounded batches. */
const selectedTrialIds = (context: Evidence, selection: SelectionManifest, ids: string[]) => {
  const selected = [...ids];
  if (!selected.length) {
    for (let offset = 0; offset < selection.count; offset += 250) {
      const batch = trialSelectionBatch(
        context.execution.id,
        context.execution.config_snapshot,
        selection,
        offset,
        250,
      );
      for (const trial of batch) {
        selected.push(trial.trial_id);
      }
    }
  }
  return selected;
};

const finalizedStatuses = (manifest: ControllerManifest, rerun: boolean) => {
  if (manifest.status !== 'unknown') {
    return ['completed', 'failed', 'cancelled'];
  }
  return rerun ? ['completed', 'failed', 'cancelled', 'unknown'] : ['completed'];
};

const readSelectedAttempt = async (
  request: ControllerSelection,
  selection: SelectionManifest,
  id: string,
) => {
  const { context, manifest } = request;
  if (!trialSelectionIncludes(selection, context.execution.config_snapshot, id)) {
    throw apiClientError('SAVED_SELECTION_INVALID', 'Select trial IDs from the frozen execution.');
  }
  const trial = await requestApiJson(
    context.account.origin,
    context.account.key,
    `${context.root}/trials/${encodeURIComponent(id)}`,
    executionTrialPageSchema.shape.items.element,
    { maxBytes: 16384, timeoutMs: null, signal: request.signal },
  );
  if (
    trial.trial_id !== id ||
    trial.is_retained ||
    !finalizedStatuses(manifest, request.rerun).includes(trial.status) ||
    manifest.selection_sha256 !== selection.sha256
  ) {
    throw apiClientError(
      'SAVED_SELECTION_INVALID',
      'The selected attempts are not finalized under this parent checkpoint.',
    );
  }
  return { trial_id: trial.trial_id, attempt: trial.attempt };
};

/** Resolve only the explicit saved selection; a single-trial request never scans a large matrix. */
export const selectControllerTrials = async (request: ControllerSelection) => {
  const { context, manifest, ids } = request;
  const selection = context.execution.selection_manifest;
  if (
    !selection ||
    manifest.selection_sha256 !== selection.sha256 ||
    new Set(ids).size !== ids.length
  ) {
    throw apiClientError(
      'SAVED_SELECTION_INVALID',
      'Select unique trial IDs from the frozen parent checkpoint.',
    );
  }
  const attempts = [];
  for (const id of selectedTrialIds(context, selection, ids)) {
    attempts.push(await readSelectedAttempt(request, selection, id));
  }
  return attempts;
};

const pageScopeDiffers = (page: ResultPage, manifest: ControllerManifest) =>
  executionDiffers(page, manifest) ||
  page.request_id !== manifest.request_id ||
  page.action_revision !== manifest.action_revision ||
  page.controller_id !== manifest.controller_id ||
  page.selection_sha256 !== manifest.selection_sha256;

/** Verify one immutable result page against the parent checkpoint before reading its entries. */
export const readControllerResultPage = async (read: ControllerPageRead) => {
  const { context, reference } = read;
  const cursor = Buffer.from(canonicalJson(toJsonValue(reference)).bytes).toString('base64url');
  const response = await requestApiJson(
    context.account.origin,
    context.account.key,
    `${context.root}/result-pages?baseline=${read.baseline}&cursor=${cursor}`,
    controllerResultPageResponseSchema,
    { maxBytes: nativeCheckpointLimits.metadata + 1024, timeoutMs: null, signal: read.signal },
  );
  const page = response.page;
  const encoded = page ? canonicalJson(toJsonValue(page)) : null;
  if (
    !page ||
    !encoded ||
    response.checkpoint_sha256 !== context.hash ||
    encoded.hash !== reference.sha256 ||
    encoded.bytes.length !== reference.bytes ||
    pageScopeDiffers(page, read.manifest)
  ) {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'The parent result page differs from its frozen checkpoint.',
    );
  }
  return page;
};
