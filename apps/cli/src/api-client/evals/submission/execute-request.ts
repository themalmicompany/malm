import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { toJsonValue } from '@malm/contracts';
import {
  executionSubmissionSchema,
  executionSelectionSchema,
  inputReferenceSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { cliErrors } from '../../../errors.ts';
import type { loadAccount } from '../../account.ts';
import { requestApiJson, readApiJson, apiClientError } from '../../client.ts';
import { readLocalJson, writeLocalJson } from '../../files/local.ts';
import { readDefinition, evaluationPath, jsonHash, type scopeFor } from '../setup/definition.ts';
import {
  executeOptionsSchema,
  submissionReceiptSchema,
  previewSchema,
} from './submission.schema.ts';

type Receipt = z.infer<typeof submissionReceiptSchema>;
type ExecuteOptions = z.infer<typeof executeOptionsSchema>;
type Selection = z.infer<typeof executionSelectionSchema>;

export type Target = {
  account: Awaited<ReturnType<typeof loadAccount>>;
  binding: ReturnType<typeof scopeFor>;
  id: string;
};
export type Submission = Target & { receipt: Receipt; receiptPath: string };

export const parseExecuteOptions = (raw: z.input<typeof executeOptionsSchema>): ExecuteOptions => {
  const result = executeOptionsSchema.safeParse(raw);
  if (result.success) {
    return result.data;
  }
  const [issue] = result.error.issues;
  const path = issue?.path.map(String).join('.');
  throw cliErrors.invalidArguments(
    `${path || 'Execute options'}: ${issue?.message ?? 'Invalid execute options.'}`,
  );
};

export const selectionFor = (trial: string[]): Selection =>
  executionSelectionSchema.parse(trial.length ? { trials: [...new Set(trial)].sort() } : {});

export const requestPreview = (target: Target, selection: Selection) =>
  requestApiJson(
    target.account.origin,
    target.account.key,
    `${evaluationPath(target.binding.organization_id, target.id)}/executions/preview`,
    previewSchema,
    { method: 'POST', json: toJsonValue(selection) },
  );

const receiptMatches = (receipt: Receipt, target: Target): boolean =>
  receipt.evaluation_id === target.id &&
  jsonHash(target.binding) ===
    jsonHash({
      origin: receipt.origin,
      profile: receipt.profile,
      organization_id: receipt.organization_id,
    }) &&
  receipt.request_sha256 === jsonHash(receipt.request);

export const loadSavedReceipt = async (resume: string, target: Target) => {
  const receiptPath = resolve(resume);
  const receipt = await readLocalJson(receiptPath, submissionReceiptSchema);
  if (!receiptMatches(receipt, target)) {
    throw apiClientError(
      'SUBMISSION_SCOPE_INVALID',
      'The receipt does not match this account, origin, evaluation or saved request.',
    );
  }
  return { receipt, receiptPath };
};

// The plan covers only Claude Code agents; a request without one stays on API keys.
const hasClaudeAgent = (evaluation: Awaited<ReturnType<typeof readDefinition>>) =>
  evaluation.config.agents.some((agent) => agent.kind === 'claude');

/** Whether a new request for this evaluation would run on the Claude plan. */
export const previewOnPlan = async (target: Target, claudePlan: boolean) =>
  claudePlan && hasClaudeAgent(await readDefinition(target.account, target.id));

const sealedRequest = async (target: Target, selection: Selection, claudePlan: boolean) => {
  const { account, binding, id } = target;
  const evaluation = await readDefinition(account, id);
  const inputs = await readApiJson(
    account.origin,
    account.key,
    `${evaluationPath(binding.organization_id, id)}/inputs`,
    inputReferenceSchema,
  );
  if (inputs.revision !== evaluation.revision) {
    throw apiClientError(
      'INPUTS_STALE',
      'Run eval setup again to seal inputs for the current revision.',
    );
  }
  return executionSubmissionSchema.parse({
    evaluation_id: id,
    request_id: randomUUID(),
    expected_revision: evaluation.revision,
    input_sha256: inputs.sha256,
    ...selection,
    ...(claudePlan && hasClaudeAgent(evaluation)
      ? { auth: { method: 'claude-plan' as const } }
      : {}),
  });
};

export const createReceipt = async (
  target: Target,
  options: ExecuteOptions & { claudePlan: boolean },
  selection: Selection,
) => {
  const request = await sealedRequest(target, selection, options.claudePlan);
  const receipt = submissionReceiptSchema.parse({
    schema_version: 1,
    ...target.binding,
    evaluation_id: target.id,
    request,
    request_sha256: jsonHash(request),
    created_at: new Date().toISOString(),
  });
  const receiptPath = resolve(
    options.receipt ??
      join(
        process.env['MALM_HOME'] ?? join(homedir(), '.malm'),
        'receipts',
        'submissions',
        `${request.request_id}.json`,
      ),
  );
  await writeLocalJson(receiptPath, toJsonValue(receipt), true);
  return { receipt, receiptPath };
};
