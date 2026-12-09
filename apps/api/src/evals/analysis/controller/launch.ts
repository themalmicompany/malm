import { join } from 'node:path';
import { ApiError } from '@malm/contracts';
import { and, eq } from 'drizzle-orm';
import { analysisExecutionSchema, controllerReviewerPlacementSchema } from '@malm/eval-contracts';
import { analysisReviewerContext, withAnalysisController } from '../controller.ts';
import { executions } from '../../database/tables/executions.ts';
import { launchAnalysisReviewer } from '../reviewer.ts';
import { analysisOutputSchema, analysisLaunchSchema } from './controller.schema.ts';
import { analysisChildDiskMiB, type PreparedAnalysis } from './prepare.ts';
import type { AnalysisJob } from './job.ts';
import { runtimeRecord } from './runtime.ts';
import { copyAnalysisPlanSecret, removeAnalysisPlanSecret } from './plan-secret.ts';
import { optionalControllerFact, saveControllerFact } from '../../executions/controller/state.ts';
import { runBoundedChild } from '../../executions/controller/runtime/child.ts';
import { childHostProof } from '../../executions/controller/runtime/child-pod.ts';
import { controllerModelCredential } from '../../executions/controller/model.ts';
import { planControllerReviewer } from '../../executions/controller/reviewers/plan.ts';
import { captureSavedReviewer } from '../../executions/controller/reviewers/capture.ts';
import {
  placeControllerReviewer,
  stopSavedReviewer,
} from '../../executions/controller/reviewers/runtime.ts';

/** A Claude analyst of a plan execution runs on the server's plan token, as its reviewers do. */
const analysisUsesPlan = async (job: AnalysisJob) =>
  job.row.reviewer_agent.kind === 'claude' &&
  (await withAnalysisController(job.pool, job.scope, async (client) => {
    const [execution] = await client
      .select({ plan: executions.uses_plan_auth })
      .from(executions)
      .where(
        and(eq(executions.org_id, job.scope.org_id), eq(executions.id, job.scope.execution_id)),
      );
    return execution?.plan === true;
  }));

const analysisModel = async (
  job: AnalysisJob,
  { observed, anchor }: PreparedAnalysis,
  planAuth: boolean,
) => {
  const model = await controllerModelCredential({
    config: job.runtime,
    pool: job.pool,
    owner: {
      org_id: job.row.org_id,
      execution_id: job.row.execution_id,
      request_id: job.row.id,
      controller_id: job.row.controller_id,
      controller_epoch: 1,
      trial_id: anchor.trial_id,
      attempt: anchor.attempt,
      purpose: 'analysis',
    },
    agent: job.row.reviewer_agent,
    directory: job.root,
    existingOnly: observed.reviewer?.launch_requested === true,
    planAuth,
  });
  const plan_auth = {
    execution_id: job.row.execution_id,
    org_id: job.row.org_id,
    analysis_id: job.row.id,
  };
  return planAuth ? { ...model, network: { ...model.network, plan_auth } } : model;
};

type AnalysisModel = Awaited<ReturnType<typeof analysisModel>>;

const planAnalysisReviewer = (
  job: AnalysisJob,
  { observed, anchor }: PreparedAnalysis,
  model: AnalysisModel,
) =>
  planControllerReviewer(
    { config: job.runtime, owner: job.owner, scope: job.scope },
    {
      ...anchor,
      context_id: analysisReviewerContext(job.scope),
      state: 'queued',
      reviewer: observed.reviewer,
    },
    { directory: job.root, network: model.network, agent: job.row.reviewer_agent.kind },
  );

type AnalysisReviewer = Awaited<ReturnType<typeof planAnalysisReviewer>>;

const assertLaunchHistory = async (
  job: AnalysisJob,
  prepared: PreparedAnalysis,
  reviewer: AnalysisReviewer,
) => {
  const launched = await optionalControllerFact(
    join(job.root, 'launch.json'),
    analysisLaunchSchema,
  );
  if (
    launched &&
    (!reviewer.launch_requested ||
      launched.input_sha256 !== prepared.inputSha256 ||
      launched.source_sha256 !== job.identity.sha256 ||
      launched.settings_sha256 !== job.row.settings_sha256)
  ) {
    throw new Error(
      'Local launch history and SQL differ. Retain the original reviewer without replay.',
    );
  }
};

/** Stop and capture an analyst a previous controller launched, then resume it without replay. */
const recoverLaunchedAnalyst = async (
  job: AnalysisJob,
  prepared: PreparedAnalysis,
  reviewer: AnalysisReviewer,
) => {
  await stopSavedReviewer(
    { config: job.runtime, owner: job.owner, scope: job.scope },
    { trial: prepared.anchor.trial_id, reviewer },
  );
  const recovery = {
    capture: await captureSavedReviewer(job.runtime, reviewer, job.root),
    status: prepared.observed.cancel_requested_at ? ('cancelled' as const) : ('unknown' as const),
  };
  const placement = controllerReviewerPlacementSchema.parse({
    scope: reviewer.operation.scope,
    context_id: reviewer.operation.context_id,
    intent: reviewer.intent,
    identity: reviewer.identity,
    environment: {
      ...reviewer.operation.environment,
      kubeconfig: job.runtime.CONTROLLER_CHILD_KUBECONFIG,
    },
  });
  return { placement, recovery };
};

/** Place the analyst and record its launch before any model session can start. */
const placeAnalyst = async (
  job: AnalysisJob,
  prepared: PreparedAnalysis,
  reviewer: AnalysisReviewer,
) => {
  // After shutdown no placement or model launch may happen. The catch leaves the claimed
  // preparation to the next controller rather than settling it here.
  job.shutdown.throwIfAborted();
  job.workSignal.throwIfAborted();
  const placement = await placeControllerReviewer(
    { config: job.runtime, owner: job.owner, scope: job.scope },
    {
      trial: {
        ...prepared.anchor,
        context_id: analysisReviewerContext(job.scope),
        state: 'queued',
        reviewer,
      },
      reviewer,
    },
    job.workSignal,
  );
  job.shutdown.throwIfAborted();
  await launchAnalysisReviewer(job.pool, job.scope);
  await saveControllerFact(join(job.root, 'launch.json'), {
    input_sha256: prepared.inputSha256,
    source_sha256: job.identity.sha256,
    settings_sha256: job.row.settings_sha256,
  });
  return { placement, recovery: undefined };
};

const executeAnalyst = async (
  job: AnalysisJob,
  prepared: PreparedAnalysis,
  { model, reviewer }: { model: AnalysisModel; reviewer: AnalysisReviewer },
) => {
  const { placement, recovery } = reviewer.launch_requested
    ? await recoverLaunchedAnalyst(job, prepared, reviewer)
    : await placeAnalyst(job, prepared, reviewer);
  const invocation = analysisExecutionSchema.parse({
    ...prepared.frozen.invocation,
    protocol: 'analysis_execute_v1',
    input_sha256: prepared.inputSha256,
    placement,
    python: job.config.CONTROLLER_PYTHON,
    model_base_url: model.base_url,
    model_nonce: model.nonce,
    ...(recovery ? { recovery } : {}),
  });
  const result = await runBoundedChild(
    job.runtime,
    {
      unit: job.unit,
      directory: job.directory,
      entry: 'controller-analysis.js',
      diskMiB: analysisChildDiskMiB,
      invocation,
      ...(recovery
        ? {}
        : { reviewer: { name: placement.identity.name, node: placement.identity.node_name } }),
    },
    recovery ? job.signal : job.workSignal,
  );
  await saveControllerFact(join(job.root, 'runtime-exit.json'), result);
  await childHostProof(job.config, job.unit);
  return runtimeRecord(job.directory, 'analysis-output.json', analysisOutputSchema);
};

/**
 * The analyst's own copy of the plan token, only when a new analyst pod will mount it: a recorded
 * output or an already launched analyst never does.
 */
const analystPlanSecret = (
  job: AnalysisJob,
  {
    prepared,
    planAuth,
    placesPod,
  }: { prepared: PreparedAnalysis; planAuth: boolean; placesPod: boolean },
) => {
  if (!planAuth || !placesPod || prepared.observed.reviewer?.launch_requested === true) {
    return undefined;
  }
  if (job.config.LOCAL_PLAN_SECRETS !== '1') {
    throw new ApiError(
      409,
      'TRIAL_PLAN_UNSUPPORTED',
      'This controller does not allow Claude plan Secrets; start the local server with malm server up or connect an API key.',
    );
  }
  return { config: job.config, analysisId: job.row.id, orgId: job.row.org_id };
};

/** Run the analyst once, or resume the output a previous controller already recorded. */
export const runAnalyst = async (job: AnalysisJob, prepared: PreparedAnalysis) => {
  const planAuth = await analysisUsesPlan(job);
  const recorded = await runtimeRecord(job.directory, 'analysis-output.json', analysisOutputSchema);
  const planSecret = analystPlanSecret(job, { prepared, planAuth, placesPod: recorded === null });
  if (planSecret) {
    await copyAnalysisPlanSecret(planSecret);
  }
  try {
    const model = await analysisModel(job, prepared, planAuth);
    const reviewer = await planAnalysisReviewer(job, prepared, model);
    await assertLaunchHistory(job, prepared, reviewer);
    return {
      output: recorded ?? (await executeAnalyst(job, prepared, { model, reviewer })),
      resumingPublication: recorded !== null,
    };
  } finally {
    // Success, failure, cancellation and shutdown all end here. A failed delete must not replace
    // the analysis outcome: the next sweep or `malm ai-providers remove claude-plan` removes it.
    if (planSecret) {
      await removeAnalysisPlanSecret(planSecret).catch(() => undefined);
    }
  }
};

export type AnalystResult = Awaited<ReturnType<typeof runAnalyst>>;
