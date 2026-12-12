import { CliError } from '../../../errors.ts';
import { claudePlanProfile } from '../../../ai-providers/claude-plan.ts';
import { claudePlanSecretExists } from '../../../ai-providers/plan-secret.ts';
import { readClaudeContainerTokenForRun } from '../../../claude-plan/container-token.ts';
import { readModelConfigSecret } from '../../../server/lifecycle/secrets/model-config.ts';
import { readK3dServerState } from '../../../server/state.ts';
import { controllerNamespace, k3dTarget } from '../../../server/lifecycle.ts';
import type { runProcess } from '../../../server/process.ts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { accountArguments } from '../../account.ts';
import { selectedLocalServer } from '../../origin.ts';
import { cancelExecution } from '../execution/access.ts';
import type { z } from 'zod';
import type { Submission } from './execute-request.ts';
import {
  createPlanSecret,
  deletePlanSecret,
  removePlanSecretRecord,
  writePlanSecretRecord,
} from './plan-secret.ts';

type AccountOptions = z.infer<typeof accountOptionsSchema>;
type PlanSecretUpload = {
  accountOptions: AccountOptions;
  submission: Submission;
  executionId: string;
  token: string;
  run: typeof runProcess;
};
type Cluster = { target: ReturnType<typeof k3dTarget>; namespace: string };

/**
 * Whether Claude Code agents run on the Claude plan: the local server has the
 * plan added and no Anthropic key, which would otherwise win.
 */
export const claudePlanSelected = async (
  accountOptions: AccountOptions,
  { resume, run }: { resume: string | undefined; run: typeof runProcess },
): Promise<boolean> => {
  // A resumed request keeps its saved auth and never creates a plan Secret again.
  if (resume !== undefined || !(await selectedLocalServer(accountOptions))) {
    return false;
  }
  // The cluster Secret, not the token file, says the plan is added; an Anthropic key wins over it.
  if (!(await claudePlanSecretExists(run))) {
    return false;
  }
  if ((await readK3dServerState())?.model_config_secret_created === true) {
    const { providers } = await readModelConfigSecret(run, k3dTarget());
    if (providers.some((route) => route.provider === 'anthropic')) {
      return false;
    }
  }
  return true;
};

/**
 * The token only for a new request that runs on the plan, so an eval with no
 * Claude Code agent never needs the token file.
 */
export const readPlanToken = async (
  claudePlan: boolean,
  request: { auth?: { method: string } | undefined },
): Promise<string | undefined> =>
  claudePlan && request.auth?.method === 'claude-plan'
    ? readClaudeContainerTokenForRun(claudePlanProfile)
    : undefined;

const planSecretHint = (
  { cancelled, removed }: { cancelled: boolean; removed: boolean },
  cancelCommand: string,
): string => {
  if (!cancelled) {
    return `Cancellation was not confirmed, so the execution may still run. Cancel it with ${cancelCommand}, then submit again with the same account and plan profile.${removed ? '' : ' Its Secret may also remain; a later malm eval command retries the removal.'}`;
  }
  return removed
    ? 'The execution was cancelled and its Secret removed. Check the cluster connection, then submit again with the same account and plan profile.'
    : 'The execution was cancelled but its Secret may remain; a later malm eval command retries the removal. Check the cluster connection, then submit again with the same account and plan profile.';
};

// A partial create can leave a Secret behind; remove it before cancelling so
// the accepted execution cannot run without a verified Secret. Keep the local
// record if that delete fails, so a later sweep retries it.
const planSecretFailure = async (upload: PlanSecretUpload, cluster: Cluster): Promise<CliError> => {
  const { accountOptions, submission, executionId, run } = upload;
  const removed = await deletePlanSecret({ run, ...cluster, executionId }).catch(() => false);
  const cancelled = await cancelExecution(accountOptions, {
    evaluation: submission.id,
    execution: executionId,
  }).then(
    () => true,
    () => false,
  );
  if (removed) {
    await removePlanSecretRecord(executionId);
  }
  const cancelCommand = [
    'malm',
    ...accountArguments(submission.account),
    'execution',
    'cancel',
    '--evaluation',
    submission.id,
    '--execution',
    executionId,
  ].join(' ');
  return new CliError({
    code: 'AI_PROVIDER_SECRET_FAILED',
    message: 'The execution was accepted but its Claude plan Secret could not be created.',
    hint: planSecretHint({ cancelled, removed }, cancelCommand),
    details: { execution_id: executionId, request_id: submission.receipt.request.request_id },
  });
};

/** Create the execution's plan Secret when its request runs on the plan. */
export const storePlanSecret = async (upload: PlanSecretUpload): Promise<void> => {
  const { accountOptions, submission, executionId, token, run } = upload;
  if (submission.receipt.request.auth === undefined) {
    return;
  }
  if (!(await selectedLocalServer(accountOptions))) {
    throw new CliError({
      code: 'AI_PROVIDER_SECRET_FAILED',
      message: 'The local server record disappeared after the execution was accepted.',
      hint: 'Run malm server up again, then cancel the execution or let it fail without a plan token.',
    });
  }
  const target = k3dTarget();
  const cluster = { target, namespace: await controllerNamespace(run, target) };
  await writePlanSecretRecord({
    schema_version: 1,
    execution_id: executionId,
    evaluation_id: submission.id,
    org_id: submission.binding.organization_id,
  });
  try {
    await createPlanSecret({
      run,
      ...cluster,
      executionId,
      orgId: submission.binding.organization_id,
      token,
    });
  } catch {
    throw await planSecretFailure(upload, cluster);
  }
};
