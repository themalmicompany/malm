import type { z } from 'zod';
import {
  savedCheckpointLimits,
  resultCaptureManifestSchema,
  isControlCheckpoint,
} from '@malm/eval-contracts';
import { loadAccount } from '../../account.ts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import type { executionIdsSchema } from '../execution/execution.schema.ts';
import { readExecution } from '../execution/access.ts';
import { jsonHash } from '../setup/definition.ts';
import { ApiHttpError, apiClientError, requestApiJson } from '../../client.ts';

const checkpoint = async (
  account: Awaited<ReturnType<typeof loadAccount>>,
  root: string,
  signal: AbortSignal,
  baseline?: string,
) =>
  requestApiJson(
    account.origin,
    account.key,
    `${root}/checkpoint${baseline ? `?baseline=${baseline}` : ''}`,
    resultCaptureManifestSchema,
    {
      maxBytes: savedCheckpointLimits.metadata,
      timeoutMs: null,
      signal,
    },
  );
export const loadEvidence = async (
  options: z.infer<typeof accountOptionsSchema>,
  ids: z.infer<typeof executionIdsSchema>,
  signal: AbortSignal,
  baseline?: string,
) => {
  const account = await loadAccount(options, signal);
  const execution = await readExecution(account, ids, signal, { captureStatus: true });
  const root = `/v1/orgs/${account.identity.organization.id}/executions/${ids.execution}`;
  let manifest: z.infer<typeof resultCaptureManifestSchema> | null;
  try {
    manifest = await checkpoint(account, root, signal, baseline);
  } catch (error) {
    if (error instanceof ApiHttpError && error.status === 404) {
      manifest = null;
    } else {
      throw error;
    }
  }
  const hash = manifest ? jsonHash(manifest) : null;
  const current = Boolean(
    manifest &&
    ('protocol' in manifest
      ? execution.worker_id === null
      : 'worker_id' in manifest &&
        manifest.worker_id === execution.worker_id &&
        manifest.owner_epoch === execution.owner_epoch) &&
    manifest.request_id === execution.work_request.request_id &&
    manifest.action_revision === execution.work_request.action_revision,
  );
  const previous = Boolean(
    manifest &&
    execution.work_request.action !== 'execute' &&
    !isControlCheckpoint(manifest) &&
    ['completed', 'failed', 'cancelled'].includes(manifest.status) &&
    hash === execution.work_request.baseline.manifest_sha256 &&
    manifest.action_revision < execution.work_request.action_revision &&
    ('protocol' in manifest
      ? execution.worker_id === null
      : manifest.owner_epoch <= execution.owner_epoch),
  );
  const reportRevision =
    manifest && 'protocol' in manifest && manifest.protocol === 'controller_execution_checkpoint_v1'
      ? manifest.request_id
      : manifest && 'kind' in manifest && manifest.kind === 'grade'
        ? manifest.result_revision
        : undefined;
  const parent =
    manifest &&
    'protocol' in manifest &&
    manifest.protocol === 'controller_execution_checkpoint_v1';
  if (
    manifest &&
    (manifest.org_id !== execution.org_id ||
      manifest.evaluation_id !== execution.evaluation_id ||
      manifest.execution_id !== execution.id ||
      (!current &&
        !previous &&
        !(
          baseline === hash && manifest.action_revision < execution.work_request.action_revision
        )) ||
      ('kind' in manifest &&
        manifest.kind === 'grade' &&
        reportRevision &&
        (reportRevision !== manifest.request_id ||
          !manifest.redaction_checked ||
          manifest.status !== 'completed' ||
          ['manifest.json', 'report-state.json', 'report.html', 'results.json'].some(
            (name) =>
              !manifest.files.some(
                (file) => file.path === `results/revisions/${reportRevision}/${name}`,
              ),
          ))) ||
      (current &&
        'kind' in manifest &&
        manifest.kind === 'grade' &&
        ((execution.work_request.action !== 'grade' &&
          execution.work_request.action !== 'render' &&
          execution.work_request.action !== 'judge') ||
          jsonHash(manifest.baseline) !== jsonHash(execution.work_request.baseline) ||
          execution.work_request.grading_revisions.some(
            (revision) =>
              !manifest.attempts.some(
                (attempt) =>
                  attempt.trial_id === revision.trial_id && attempt.attempt === revision.attempt,
              ),
          ))) ||
      (current &&
        (execution.work_request.action === 'grade' ||
          execution.work_request.action === 'render' ||
          execution.work_request.action === 'judge') &&
        !parent &&
        (!('kind' in manifest) || manifest.kind !== 'grade')) ||
      (current &&
        execution.work_request.action === 'rerun' &&
        !parent &&
        (!('kind' in manifest) || manifest.kind !== 'rerun')) ||
      (current &&
        'kind' in manifest &&
        manifest.kind === 'rerun' &&
        (execution.work_request.action !== 'rerun' ||
          jsonHash(manifest.baseline) !== jsonHash(execution.work_request.baseline) ||
          manifest.task_checkpoint.attempts.length !== execution.work_request.rerun_trials.length ||
          execution.work_request.rerun_trials.some(
            (trial) =>
              !manifest.task_checkpoint.attempts.some(
                (attempt) =>
                  attempt.trial_id === trial.trial_id && attempt.attempt === trial.attempt,
              ),
          ))) ||
      (current &&
        execution.work_request.action === 'render' &&
        manifest.status === 'completed' &&
        reportRevision !== execution.work_request.request_id) ||
      manifest.config_sha256 !== jsonHash(execution.config_snapshot) ||
      manifest.input_sha256 !== execution.input_manifest.sha256 ||
      ('protocol' in manifest && manifest.protocol === 'controller_execution_checkpoint_v1'
        ? !execution.selection_manifest ||
          manifest.selection_sha256 !== execution.selection_manifest.sha256 ||
          manifest.progress.total !== execution.selection_manifest.count
        : manifest.attempts.length !== execution.selected_trials.length ||
          execution.selected_trials.some(
            (trial) =>
              !manifest.attempts.some(
                (attempt) =>
                  attempt.trial_id === trial.trial_id &&
                  (previous &&
                  execution.work_request.action === 'rerun' &&
                  execution.work_request.rerun_trials.some(
                    (selected) => selected.trial_id === trial.trial_id,
                  )
                    ? attempt.attempt < trial.attempt
                    : attempt.attempt === trial.attempt),
              ),
          )))
  ) {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'Retained evidence differs from this execution and its selected attempts.',
    );
  }
  const source =
    manifest && (previous || ('kind' in manifest && ['grade', 'rerun'].includes(manifest.kind)))
      ? {
          request_id: manifest.request_id,
          action_revision: manifest.action_revision,
          current,
          report_revision: reportRevision ?? null,
        }
      : null;
  return { account, execution, root, manifest, hash, current, source, baseline };
};
export const unchanged = async (
  context: Awaited<ReturnType<typeof loadEvidence>>,
  signal: AbortSignal,
) => {
  const hash = jsonHash(await checkpoint(context.account, context.root, signal, context.baseline));
  const execution = await readExecution(
    context.account,
    {
      evaluation: context.execution.evaluation_id,
      execution: context.execution.id,
    },
    signal,
  );
  if (
    hash !== context.hash ||
    execution.work_request.request_id !== context.execution.work_request.request_id ||
    execution.work_request.action_revision !== context.execution.work_request.action_revision
  ) {
    throw apiClientError(
      'RESULT_CHANGED',
      'The current action or evidence checkpoint changed. Retry the read or use a fresh download directory.',
    );
  }
};
