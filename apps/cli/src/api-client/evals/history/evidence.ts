import {
  savedCheckpointLimits,
  resultCaptureManifestSchema,
  trialSelectionIncludes,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../../account.schema.ts';
import type { executionIdsSchema } from '../execution/execution.schema.ts';
import { loadAccount } from '../../account.ts';
import { readExecution } from '../execution/access.ts';
import { jsonHash } from '../setup/definition.ts';
import { apiClientError, requestApiJson } from '../../client.ts';

const checkpoint = async (
  account: Awaited<ReturnType<typeof loadAccount>>,
  root: string,
  signal: AbortSignal,
) => {
  const manifest = await requestApiJson(
    account.origin,
    account.key,
    `${root}/checkpoint`,
    resultCaptureManifestSchema,
    {
      maxBytes: savedCheckpointLimits.metadata,
      signal,
    },
  );
  if ('protocol' in manifest && manifest.protocol === 'controller_execution_checkpoint_v1') {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'An attempt download requires its original native checkpoint.',
    );
  }
  return manifest;
};

export const loadAttemptEvidence = async (
  options: z.infer<typeof accountOptionsSchema>,
  ids: z.infer<typeof executionIdsSchema> & { trial: string; attempt: number },
  signal: AbortSignal,
) => {
  const account = await loadAccount(options, signal);
  const execution = await readExecution(account, ids, signal);
  const root = `/v1/orgs/${account.identity.organization.id}/executions/${ids.execution}/trials/${encodeURIComponent(ids.trial)}/attempts/${String(ids.attempt)}`;
  const manifest = await checkpoint(account, root, signal);
  if (
    manifest.org_id !== execution.org_id ||
    manifest.evaluation_id !== execution.evaluation_id ||
    manifest.execution_id !== execution.id ||
    manifest.action_revision > execution.work_request.action_revision ||
    ('protocol' in manifest
      ? execution.worker_id !== null
      : manifest.owner_epoch > execution.owner_epoch) ||
    manifest.config_sha256 !== jsonHash(execution.config_snapshot) ||
    manifest.input_sha256 !== execution.input_manifest.sha256 ||
    ('kind' in manifest && manifest.kind === 'grade') ||
    !manifest.attempts.some(
      (item) => item.trial_id === ids.trial && item.attempt === ids.attempt,
    ) ||
    manifest.attempts.some(
      (item) =>
        !(execution.selection_manifest
          ? trialSelectionIncludes(
              execution.selection_manifest,
              execution.config_snapshot,
              item.trial_id,
            )
          : execution.selected_trials.some((trial) => trial.trial_id === item.trial_id)),
    )
  ) {
    throw apiClientError(
      'RESULT_SCOPE_INVALID',
      'Historical evidence differs from the selected execution or trial attempt.',
    );
  }
  return {
    account,
    execution,
    root,
    manifest,
    hash: jsonHash(manifest),
    source: null,
    historical_attempt: {
      trial_id: ids.trial,
      attempt: ids.attempt,
      request_id: manifest.request_id,
    },
  };
};

export const unchangedAttemptEvidence = async (
  context: Awaited<ReturnType<typeof loadAttemptEvidence>>,
  signal: AbortSignal,
) => {
  if (jsonHash(await checkpoint(context.account, context.root, signal)) !== context.hash) {
    throw apiClientError(
      'RESULT_CHANGED',
      'The selected historical checkpoint changed. Retain the partial receipt and use a fresh download directory.',
    );
  }
};
