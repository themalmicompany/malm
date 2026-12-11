import { CliError } from '../../../errors.ts';
import type { EvalAgent, ExecutionPlan } from '@malm/eval-contracts';
import { agentPlan, modelRouteForAgent } from '@malm/eval-contracts';
import { chatgptPlanAuthJson, readChatgptLogin } from '../../../ai-providers/chatgpt-login.ts';
import { readChatgptPlanModels } from '../../../ai-providers/chatgpt-plan-models.ts';
import { readModelConfigSecret } from '../../../server/lifecycle/secrets/model-config.ts';
import { readServerState } from '../../../server/state.ts';
import { claudePlanProfile } from '../../../ai-providers/claude-plan.ts';
import { claudePlanModels, claudePlanSecretExists } from '../../../ai-providers/plan-secret.ts';
import { readClaudeContainerTokenForRun } from '../../../claude-plan/container-token.ts';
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
  type PlanCredentials,
} from './plan-secret.ts';

type AccountOptions = z.infer<typeof accountOptionsSchema>;
type PlanSecretUpload = {
  accountOptions: AccountOptions;
  submission: Submission;
  executionId: string;
  credentials: PlanCredentials;
  run: typeof runProcess;
};
type Cluster = { target: ReturnType<typeof k3dTarget>; namespace: string };

/** The plans connected on the local server and the models its provider keys serve, read once per submission. */
export type ConnectedPlans = {
  claude: boolean;
  chatgptModels: string[] | undefined;
  keyModels: string[];
};

/** The plans this machine's local server has added, and the models its keys serve. */
export const connectedPlans = async (
  accountOptions: AccountOptions,
  { resume, run }: { resume: string | undefined; run: typeof runProcess },
): Promise<ConnectedPlans> => {
  // A resumed request keeps its saved auth and never creates a plan Secret again.
  if (resume !== undefined || !(await selectedLocalServer(accountOptions))) {
    return { claude: false, chatgptModels: undefined, keyModels: [] };
  }
  // The cluster Secret and ConfigMap, not this machine's files, say a plan is added.
  const keys =
    (await readServerState())?.model_config_secret_created === true
      ? (await readModelConfigSecret(run, k3dTarget())).providers
      : [];
  return {
    claude: await claudePlanSecretExists(run),
    chatgptModels: await readChatgptPlanModels(run),
    keyModels: keys.flatMap((route) => route.allowedModels),
  };
};

/**
 * The plans an evaluation runs on. A plan carries every agent of its kind, so it is used when it
 * accepts all their models; otherwise provider keys carry them. A model neither serves is refused.
 */
export const evaluationPlans = (
  connected: ConnectedPlans,
  agents: readonly EvalAgent[],
): ExecutionPlan[] => {
  const covered = [
    {
      plan: 'claude-plan',
      label: 'Claude plan',
      agent: 'Claude Code',
      models: connected.claude ? claudePlanModels : undefined,
    },
    {
      plan: 'chatgpt-plan',
      label: 'ChatGPT plan',
      agent: 'Codex',
      models: connected.chatgptModels,
    },
  ] as const;
  const plans: ExecutionPlan[] = [];
  for (const { plan, label, agent, models } of covered) {
    const planned = agents.filter((entry) => agentPlan(entry) === plan);
    if (models === undefined || planned.length === 0) {
      continue;
    }
    const wanted = planned.map((entry) => modelRouteForAgent(entry).model);
    const unplanned = [...new Set(wanted.filter((model) => !models.includes(model)))];
    if (unplanned.length === 0) {
      plans.push(plan);
      continue;
    }
    // The CLI owns this check: the API has no account model list to check a plan against.
    const keyless = [...new Set(wanted.filter((model) => !connected.keyModels.includes(model)))];
    if (keyless.length > 0) {
      throw new CliError({
        code: 'PLAN_MODEL_UNSUPPORTED',
        message: `The ${label} does not accept ${unplanned.join(', ')}, so every ${agent} agent needs a provider key, and no key serves ${keyless.join(', ')}. The ${label} accepts: ${models.join(', ')}.`,
        hint: `Change the agent models in eval.json and run malm eval setup again, or add a key that serves them with malm ai-providers add.`,
        details: { plan, models: models.join(',') },
      });
    }
  }
  return plans;
};

/**
 * What a dry run says about the plans it would use. It reads the ChatGPT login, with no network
 * call, so a stale login fails here rather than after submit.
 */
export const planNote = async (
  connected: ConnectedPlans,
  plans: readonly ExecutionPlan[],
): Promise<string | undefined> => {
  if (plans.includes('chatgpt-plan')) {
    await readChatgptLogin();
  }
  // As the API decides: an Anthropic key keeps the reviews.
  const planReviews =
    plans.includes('claude-plan') &&
    !connected.keyModels.some((model) => model.startsWith('claude-'));
  const notes = [
    ...(plans.includes('claude-plan') ? ['Claude Code agents run on the Claude plan.'] : []),
    ...(plans.includes('chatgpt-plan') ? ['Codex agents run on the ChatGPT plan.'] : []),
    planReviews
      ? 'AI reviews, and analysis of Claude Code agents, run on the Claude plan.'
      : 'AI reviews use provider keys.',
    'Plan runs count against the plan usage limits.',
  ];
  return plans.length > 0 ? notes.join(' ') : undefined;
};

/** The credentials for the request's plans; none on a resumed request, which connects no plan. */
export const readPlanCredentials = async (
  connected: ConnectedPlans,
  request: { auth?: { plans: readonly ExecutionPlan[] } | undefined },
): Promise<PlanCredentials | undefined> => {
  const plans = (request.auth?.plans ?? []).filter((plan) =>
    plan === 'claude-plan' ? connected.claude : connected.chatgptModels !== undefined,
  );
  if (plans.length === 0) {
    return undefined;
  }
  return {
    ...(plans.includes('claude-plan')
      ? { claudeToken: await readClaudeContainerTokenForRun(claudePlanProfile) }
      : {}),
    ...(plans.includes('chatgpt-plan')
      ? { chatgptAuthJson: chatgptPlanAuthJson(await readChatgptLogin()) }
      : {}),
  };
};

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
    message: 'The execution was accepted but its plan Secret could not be created.',
    hint: planSecretHint({ cancelled, removed }, cancelCommand),
    details: { execution_id: executionId, request_id: submission.receipt.request.request_id },
  });
};

/** Create the execution's plan Secret when its request runs on the plan. */
export const storePlanSecret = async (upload: PlanSecretUpload): Promise<void> => {
  const { accountOptions, submission, executionId, credentials, run } = upload;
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
      credentials,
    });
  } catch {
    throw await planSecretFailure(upload, cluster);
  }
};
