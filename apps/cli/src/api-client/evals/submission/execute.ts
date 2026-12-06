import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { CliError, cliErrors } from '../../../errors.ts';
import { shellArgument } from '../../../presentation.ts';
import { toJsonValue } from '@malm/contracts';

import {
  executionSchema,
  executionSubmissionSchema,
  executionSelectionSchema,
  inputReferenceSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { loadAccount, accountArguments } from '../../account.ts';
import {
  requestApiJson,
  readApiJson,
  ApiHttpError,
  apiClientError,
  unsupportedCliVersion,
} from '../../client.ts';
import { readLocalJson, writeLocalJson } from '../../files/local.ts';
import { readDefinition, scopeFor, evaluationPath, jsonHash } from '../setup/definition.ts';
import { apiErrorDetails, submissionOutcomeUncertain } from '../outcome.ts';
import { readClaudeContainerTokenForRun } from '../../../claude-plan/container-token.ts';
import { controllerNamespace, k3dTarget } from '../../../server/lifecycle.ts';
import { selectedLocalServer } from '../../origin.ts';
import { runProcess } from '../../../server/process.ts';
import {
  createPlanSecret,
  deletePlanSecret,
  removePlanSecretRecord,
  writePlanSecretRecord,
} from './plan-secret.ts';
import { cancelExecution } from '../execution/access.ts';
import {
  executeOptionsSchema,
  submissionReceiptSchema,
  previewSchema,
} from './submission.schema.ts';

const submitEvaluation = async (
  accountOptions: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof executeOptionsSchema>,
  dependencies: { run?: typeof runProcess } = {},
) => {
  const optionsResult = executeOptionsSchema.safeParse(raw);
  if (!optionsResult.success) {
    const [issue] = optionsResult.error.issues;
    const path = issue?.path.map(String).join('.');
    throw cliErrors.invalidArguments(
      `${path || 'Execute options'}: ${issue?.message ?? 'Invalid execute options.'}`,
    );
  }
  const options = optionsResult.data,
    id = options.evaluation;
  const planProfile = options.claudePlan === true ? 'default' : options.claudePlan;
  let planToken: string | undefined;
  if (planProfile) {
    if (!(await selectedLocalServer(accountOptions))) {
      throw new CliError({
        code: 'CLAUDE_PLAN_SERVER_UNSUPPORTED',
        message: 'Claude plan authentication requires a local Malm server.',
        hint: 'Start one with malm server up, then retry. Plan auth works only with a local server; connect an API key for other servers.',
      });
    }
    planToken = await readClaudeContainerTokenForRun(planProfile);
  }
  const account = await loadAccount(accountOptions),
    binding = scopeFor(account);
  const root = evaluationPath(binding.organization_id, id);
  const selection = executionSelectionSchema.parse(
    options.trial.length ? { trials: [...new Set(options.trial)].sort() } : {},
  );
  if (options.dryRun) {
    const preview = await requestApiJson(
      account.origin,
      account.key,
      `${root}/executions/preview`,
      previewSchema,
      { method: 'POST', json: toJsonValue(selection) },
    );
    return {
      evaluation_id: id,
      organization_id: binding.organization_id,
      dry_run: true,
      ...preview,
    };
  }
  let receipt: z.infer<typeof submissionReceiptSchema>, receiptPath: string;
  if (options.resume) {
    receiptPath = resolve(options.resume);
    receipt = await readLocalJson(receiptPath, submissionReceiptSchema);
    if (
      receipt.evaluation_id !== id ||
      jsonHash(binding) !==
        jsonHash({
          origin: receipt.origin,
          profile: receipt.profile,
          organization_id: receipt.organization_id,
        }) ||
      receipt.request_sha256 !== jsonHash(receipt.request)
    ) {
      throw apiClientError(
        'SUBMISSION_SCOPE_INVALID',
        'The receipt does not match this account, origin, evaluation or saved request.',
      );
    }
  } else {
    const evaluation = await readDefinition(account, id);
    const inputs = await readApiJson(
      account.origin,
      account.key,
      `${root}/inputs`,
      inputReferenceSchema,
    );
    if (inputs.revision !== evaluation.revision) {
      throw apiClientError(
        'INPUTS_STALE',
        'Run eval setup again to seal inputs for the current revision.',
      );
    }
    const request = executionSubmissionSchema.parse({
      evaluation_id: id,
      request_id: randomUUID(),
      expected_revision: evaluation.revision,
      input_sha256: inputs.sha256,
      ...selection,
      ...(planProfile ? { auth: { method: 'claude-plan' as const } } : {}),
    });
    receipt = submissionReceiptSchema.parse({
      schema_version: 1,
      ...binding,
      evaluation_id: id,
      request,
      request_sha256: jsonHash(request),
      created_at: new Date().toISOString(),
    });
    receiptPath = resolve(
      options.receipt ??
        join(
          process.env['MALM_HOME'] ?? join(homedir(), '.malm'),
          'receipts',
          'submissions',
          `${request.request_id}.json`,
        ),
    );
    await writeLocalJson(receiptPath, toJsonValue(receipt), true);
  }
  try {
    const execution = receipt.execution_id
      ? await readApiJson(
          account.origin,
          account.key,
          `/v1/orgs/${binding.organization_id}/executions/${receipt.execution_id}`,
          executionSchema,
          2 * 1024 ** 2,
        )
      : await requestApiJson(
          account.origin,
          account.key,
          `/v1/orgs/${binding.organization_id}/executions`,
          executionSchema,
          {
            method: 'POST',
            json: toJsonValue(receipt.request),
            statuses: [200, 202],
            maxBytes: 2 * 1024 ** 2,
          },
        );
    if (
      execution.org_id !== binding.organization_id ||
      execution.evaluation_id !== id ||
      execution.work_request.request_id !== receipt.request.request_id ||
      execution.work_request.request_hash !== receipt.request_sha256 ||
      execution.input_manifest.sha256 !== receipt.request.input_sha256 ||
      execution.input_manifest.revision !== receipt.request.expected_revision ||
      (receipt.execution_id && execution.id !== receipt.execution_id)
    ) {
      throw apiClientError(
        'EXECUTION_SCOPE_INVALID',
        'The execution response differs from the saved submission.',
      );
    }
    await writeLocalJson(receiptPath, toJsonValue({ ...receipt, execution_id: execution.id }));
    if (planProfile && planToken) {
      if (!(await selectedLocalServer(accountOptions))) {
        throw new CliError({
          code: 'CLAUDE_PLAN_SECRET_FAILED',
          message: 'The local server record disappeared after the execution was accepted.',
          hint: 'Run malm server up again, then cancel the execution or let it fail without a plan token.',
        });
      }
      const target = k3dTarget();
      const run = dependencies.run ?? runProcess;
      const namespace = await controllerNamespace(run, target);
      await writePlanSecretRecord({
        schema_version: 1,
        execution_id: execution.id,
        evaluation_id: id,
        org_id: binding.organization_id,
      });
      try {
        await createPlanSecret({
          run,
          target,
          namespace,
          executionId: execution.id,
          orgId: binding.organization_id,
          token: planToken,
        });
      } catch {
        // A partial create can leave a Secret behind; remove it before cancelling
        // so the accepted execution cannot run without a verified Secret. Keep
        // the local record if that delete fails, so a later sweep retries it.
        const removed = await deletePlanSecret({
          run,
          target,
          namespace,
          executionId: execution.id,
        }).catch(() => false);
        const cancelled = await cancelExecution(accountOptions, {
          evaluation: id,
          execution: execution.id,
        }).then(
          () => true,
          () => false,
        );
        if (removed) {
          await removePlanSecretRecord(execution.id);
        }
        const cancelCommand = [
          'malm',
          ...accountArguments(account),
          'execution',
          'cancel',
          '--evaluation',
          id,
          '--execution',
          execution.id,
        ].join(' ');
        throw new CliError({
          code: 'CLAUDE_PLAN_SECRET_FAILED',
          message: 'The execution was accepted but its Claude plan Secret could not be created.',
          hint: cancelled
            ? removed
              ? 'The execution was cancelled and its Secret removed. Check the cluster connection, then submit again with the same account and plan profile.'
              : 'The execution was cancelled but its Secret may remain; a later malm eval command retries the removal. Check the cluster connection, then submit again with the same account and plan profile.'
            : `Cancellation was not confirmed, so the execution may still run. Cancel it with ${cancelCommand}, then submit again with the same account and plan profile.${removed ? '' : ' Its Secret may also remain; a later malm eval command retries the removal.'}`,
          details: { execution_id: execution.id, request_id: receipt.request.request_id },
        });
      }
    }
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
    if (error instanceof CliError && error.code === 'CLAUDE_PLAN_SECRET_FAILED') {
      throw error;
    }
    if (unsupportedCliVersion(error)) {
      throw error;
    }
    const uncertain = submissionOutcomeUncertain(error);
    const resumeHint = `Resume the same request with ${[
      'malm',
      ...accountArguments(account),
      'eval',
      'execute',
      '--evaluation',
      id,
      '--resume',
      receiptPath,
    ]
      .map(shellArgument)
      .join(' ')}.`;
    let hint = uncertain ? resumeHint : error instanceof ApiHttpError ? error.hint : '';
    if (!uncertain && error instanceof ApiHttpError && error.status === 429) {
      hint += ' ' + resumeHint;
    }
    throw new CliError({
      code: uncertain ? 'SUBMISSION_UNCERTAIN' : 'EXECUTION_REJECTED',
      message: uncertain
        ? 'The API may have accepted the execution. Do not create a replacement request.'
        : error instanceof ApiHttpError
          ? error.message
          : 'The API rejected the execution submission.',
      hint,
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

export const executeEvaluation: typeof submitEvaluation = async (...args) => {
  try {
    return await submitEvaluation(...args);
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw apiClientError(
      'EXECUTION_UNAVAILABLE',
      'Could not validate the request, receipt or current sealed inputs. Check setup and receipt flags before retrying.',
    );
  }
};
