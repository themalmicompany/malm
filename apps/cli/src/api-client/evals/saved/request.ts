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
  executionSchema,
  savedRequestHash,
  trialForId,
} from '@malm/eval-contracts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { loadAccount, accountArguments } from '../../account.ts';
import {
  ApiHttpError,
  apiClientError,
  requestApiJson,
  unsupportedCliVersion,
} from '../../client.ts';
import { readLocalJson, writeLocalJson } from '../../files/local.ts';
import { scopeFor, jsonHash } from '../setup/definition.ts';
import { apiErrorDetails, submissionOutcomeUncertain } from '../outcome.ts';
import { scopedExecution } from '../execution/access.ts';
import { loadEvidence, unchanged } from '../results/context.ts';
import { selectControllerTrials } from '../results/controller.ts';
import { savedActionOptionsSchema, savedActionReceiptSchema } from './saved.schema.ts';

type SavedAction = 'grade' | 'rerun' | 'render' | 'judge';

const submitSavedAction = async (
  action: SavedAction,
  accountOptions: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof savedActionOptionsSchema>,
  signal: AbortSignal,
) => {
  const options = savedActionOptionsSchema.parse(raw);
  const label = action === 'judge' ? 'review' : action;
  const errorPrefix =
    action === 'judge'
      ? 'JUDGING'
      : action === 'grade'
        ? 'GRADING'
        : action === 'render'
          ? 'RENDERING'
          : 'RERUN';
  if (options.baseline && action !== 'judge') {
    throw apiClientError(
      'SAVED_OPTIONS_INVALID',
      'Only review accepts an explicit recovery baseline.',
    );
  }
  const context = options.resume
    ? null
    : await loadEvidence(accountOptions, options, signal, options.baseline);
  const account = context?.account ?? (await loadAccount(accountOptions, signal));
  const binding = scopeFor(account);
  const scope = {
    orgId: binding.organization_id,
    evaluationId: options.evaluation,
    executionId: options.execution,
  };
  let receipt: z.infer<typeof savedActionReceiptSchema>, receiptPath: string;
  if (options.resume) {
    receiptPath = resolve(options.resume);
    receipt = await readLocalJson(receiptPath, savedActionReceiptSchema);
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
      receipt.request_sha256 !== savedRequestHash(action, scope, receipt.request)
    ) {
      throw apiClientError(
        `${errorPrefix}_SCOPE_INVALID`,
        'The saved action receipt does not match this account, origin, execution or saved request.',
      );
    }
  } else {
    const manifest = context?.manifest;
    const explicitlySelectedUnknown =
      (action === 'judge' || action === 'rerun') &&
      options.trial.length > 0 &&
      context?.current &&
      context.execution.status === 'unknown' &&
      manifest &&
      'protocol' in manifest &&
      manifest.protocol === 'controller_execution_checkpoint_v1' &&
      manifest.status === 'unknown';
    if (
      !context ||
      !manifest ||
      !context.hash ||
      isControlCheckpoint(manifest) ||
      (!explicitlySelectedUnknown &&
        (!['completed', 'failed', 'cancelled'].includes(context.execution.status) ||
          !['completed', 'failed', 'cancelled'].includes(manifest.status))) ||
      ('attempts' in manifest &&
        manifest.attempts.some((attempt) => ['queued', 'running'].includes(attempt.status)))
    ) {
      const message =
        'Saved actions require a finalized execution and its verified saved native evidence.';
      throw action === 'rerun'
        ? new CliError({
            code: 'RERUN_BASELINE_UNAVAILABLE',
            message,
            hint: 'This execution cannot be rerun. Start a new execution with `malm eval execute`.',
          })
        : apiClientError(`${errorPrefix}_BASELINE_UNAVAILABLE`, message);
    }
    if (action === 'render' && (options.trial.length || !manifest.redaction_checked)) {
      throw apiClientError(
        'RENDERING_SELECTION_INVALID',
        'Render the complete verified sanitized checkpoint without --trial.',
      );
    }
    const attempts =
      'protocol' in manifest && manifest.protocol === 'controller_execution_checkpoint_v1'
        ? action === 'render'
          ? []
          : await selectControllerTrials(
              context,
              manifest,
              options.trial,
              signal,
              action === 'rerun',
            )
        : manifest.attempts;
    if (
      new Set(options.trial).size !== options.trial.length ||
      options.trial.some((id) => !attempts.some((attempt) => attempt.trial_id === id))
    ) {
      throw apiClientError(
        `${errorPrefix}_SELECTION_INVALID`,
        'Select unique trial IDs from the verified checkpoint.',
      );
    }
    const trials = attempts
      .filter((attempt) => !options.trial.length || options.trial.includes(attempt.trial_id))
      .map(({ trial_id, attempt }) => ({ trial_id, attempt }))
      .sort((a, b) => a.trial_id.localeCompare(b.trial_id));
    await unchanged(context, signal);
    if (options.dryRun) {
      return {
        dry_run: true,
        organization_id: binding.organization_id,
        evaluation_id: options.evaluation,
        execution_id: options.execution,
        baseline_sha256: context.hash,
        expected_revision: context.execution.work_request.action_revision,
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
    }
    const request = (
      action === 'render' ? executionRenderRequestSchema : executionGradeRequestSchema
    ).parse({
      request_id: randomUUID(),
      expected_revision: context.execution.work_request.action_revision,
      baseline_sha256: context.hash,
      trials,
    });
    receipt = savedActionReceiptSchema.parse({
      schema_version: 1,
      action,
      ...binding,
      evaluation_id: options.evaluation,
      execution_id: options.execution,
      request,
      request_sha256: savedRequestHash(action, scope, request),
      created_at: new Date().toISOString(),
    });
    receiptPath = resolve(
      options.receipt ??
        join(
          process.env['MALM_HOME'] ?? join(homedir(), '.malm'),
          'receipts',
          action === 'judge'
            ? 'judging'
            : action === 'grade'
              ? 'grading'
              : action === 'render'
                ? 'rendering'
                : 'reruns',
          `${request.request_id}.json`,
        ),
    );
    await writeLocalJson(receiptPath, toJsonValue(receipt), true);
  }
  try {
    const execution = scopedExecution(
      await requestApiJson(
        account.origin,
        account.key,
        `/v1/orgs/${binding.organization_id}/executions/${options.execution}/${label}`,
        executionSchema,
        {
          method: 'POST',
          json: toJsonValue(receipt.request),
          statuses: [200, 202],
          maxBytes: 2 * 1024 ** 2,
          ...(action === 'judge' ? { timeoutMs: null } : {}),
          signal,
        },
      ),
      binding.organization_id,
      options.evaluation,
      options.execution,
    );
    const work = execution.work_request;
    const budgetedJudge = work.action === 'judge' && !execution.selection_manifest;
    if (
      work.action === 'execute' ||
      work.action !== action ||
      work.request_id !== receipt.request.request_id ||
      work.request_hash !== receipt.request_sha256 ||
      work.action_revision !== receipt.request.expected_revision + 1 ||
      work.baseline.manifest_sha256 !== receipt.request.baseline_sha256 ||
      ((work.action === 'grade' || work.action === 'judge') &&
        ((budgetedJudge
          ? execution.resources.model_calls < 1
          : execution.resources.model_calls !== 0) ||
          (budgetedJudge
            ? execution.resources.model_tokens < 1
            : execution.resources.model_tokens !== 0) ||
          jsonHash(
            work.grading_revisions
              .map(({ trial_id, attempt }) => ({ trial_id, attempt }))
              .sort((a, b) => a.trial_id.localeCompare(b.trial_id)),
          ) !== jsonHash(receipt.request.trials))) ||
      (work.action === 'render' &&
        (execution.resources.model_calls !== 0 ||
          execution.resources.model_tokens !== 0 ||
          work.grading_revisions.length !== 0 ||
          jsonHash(
            (execution.selection_manifest ? [] : execution.selected_trials)
              .map(({ trial_id, attempt }) => ({ trial_id, attempt }))
              .sort((a, b) => a.trial_id.localeCompare(b.trial_id)),
          ) !== jsonHash(receipt.request.trials))) ||
      (work.action === 'rerun' &&
        (work.rerun_trials.some((trial) => {
          if (execution.selection_manifest) {
            const frozen = trialForId(execution.id, execution.config_snapshot, trial.trial_id);
            return (
              !frozen ||
              frozen.scenario_id !== trial.scenario_id ||
              frozen.coding_agent_index !== trial.coding_agent_index ||
              frozen.repetition !== trial.repetition
            );
          }
          return !execution.selected_trials.some(
            (selected) => jsonHash(selected) === jsonHash(trial),
          );
        }) ||
          work.rerun_trials.length !== receipt.request.trials.length ||
          work.rerun_trials.some(
            (trial) =>
              !receipt.request.trials.some(
                (source) => source.trial_id === trial.trial_id && trial.attempt > source.attempt,
              ),
          )))
    ) {
      throw apiClientError(
        `${errorPrefix}_SCOPE_INVALID`,
        'The response differs from the saved action or its selected attempts.',
      );
    }
    await writeLocalJson(
      receiptPath,
      toJsonValue({ ...receipt, accepted_action_revision: work.action_revision }),
    );
    return {
      execution,
      receipt_path: receiptPath,
      resumed: Boolean(options.resume),
      next_action: {
        argv: [
          'malm',
          ...accountArguments(account),
          'execution',
          'watch',
          '--evaluation',
          execution.evaluation_id,
          '--execution',
          execution.id,
          '--request',
          execution.work_request.request_id,
        ],
        cwd: process.cwd(),
      },
    };
  } catch (error) {
    if (unsupportedCliVersion(error)) {
      throw error;
    }
    const uncertain = submissionOutcomeUncertain(error);
    throw new CliError({
      code: uncertain ? `${errorPrefix}_UNCERTAIN` : `${errorPrefix}_REJECTED`,
      message: uncertain
        ? `The API may have accepted ${label}. Do not create a replacement request.`
        : `The API rejected ${label}.`,
      hint: `Resume the same request with execution ${label} using the same IDs and --resume <receipt_path>. A retired request must be read as history.`,
      retryable: uncertain || (error instanceof ApiHttpError && error.status === 429),
      details: {
        request_id: receipt.request.request_id,
        receipt_path: receiptPath,
        outcome_uncertain: uncertain,
        ...apiErrorDetails(error),
      },
    });
  }
};

export const requestSavedEvaluation = async (
  action: SavedAction,
  accountOptions: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof savedActionOptionsSchema>,
) => {
  const controller = new AbortController();
  const interrupt = () => {
    controller.abort();
  };
  process.once('SIGINT', interrupt);
  try {
    return await submitSavedAction(action, accountOptions, raw, controller.signal);
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw apiClientError(
      `${action === 'judge' ? 'JUDGING' : action === 'grade' ? 'GRADING' : action === 'render' ? 'RENDERING' : 'RERUN'}_UNAVAILABLE`,
      'Could not validate the saved selection or receipt. No replacement request was created.',
    );
  } finally {
    process.removeListener('SIGINT', interrupt);
  }
};
