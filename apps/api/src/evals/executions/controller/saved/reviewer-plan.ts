import { agentPlan, trialForId } from '@malm/eval-contracts';
import { readControllerSavedWork } from '../actions/saved.ts';
import { isUnrecoverableControllerError, reportControllerError } from '../diagnostics.ts';
import { controllerModelCredential } from '../model.ts';
import { planControllerReviewer } from '../reviewers/plan.ts';
import { savedReviewerOwner } from './reviewer-owner.ts';
import { closeSavedTrial, type SavedTrialSite } from './context.ts';

type SavedAgent = NonNullable<SavedTrialSite['work']['config']['agents'][number]>;

/** The reviewer runs on the plan its own agent ran on; any other agent's key stays its key. */
const reviewerPlan = (site: SavedTrialSite, agent: SavedAgent) => {
  const plan = agentPlan(agent);
  return plan === 'claude-plan'
    ? site.work.plan_auth === true
      ? plan
      : undefined
    : plan === 'chatgpt-plan'
      ? site.work.chatgpt_plan === true
        ? plan
        : undefined
      : undefined;
};

const reviewerModel = (site: SavedTrialSite, agent: SavedAgent) => {
  const { run, trial, directory } = site;
  return controllerModelCredential({
    config: run.runtime,
    pool: run.pool,
    owner: {
      org_id: run.scope.org_id,
      execution_id: run.scope.execution_id,
      request_id: run.scope.request_id,
      controller_id: run.scope.controller_id,
      controller_epoch: run.scope.action_revision,
      trial_id: trial.trial_id,
      attempt: trial.attempt,
      purpose: 'judge',
    },
    agent,
    directory,
    existingOnly: trial.state !== 'queued',
    planAuth: reviewerPlan(site, agent) !== undefined,
  });
};

/** Plan the reviewer pod. Undefined once an unrecoverable plan error closed the trial. */
const planReviewer = (
  site: SavedTrialSite,
  model: Awaited<ReturnType<typeof reviewerModel>>,
  agent: SavedAgent,
) => {
  const { run, trial } = site;
  const { scope } = run;
  const plan = reviewerPlan(site, agent);
  return planControllerReviewer(
    { config: run.runtime, owner: savedReviewerOwner(run.pool), scope: run.scope },
    { ...trial, context_id: trial.grade_id },
    {
      directory: site.directory,
      network: plan
        ? {
            ...model.network,
            plan_auth: {
              execution_id: scope.execution_id,
              org_id: scope.org_id,
              analysis_id: trial.grade_id,
              plans: [plan],
            },
          }
        : model.network,
      agent: agent.kind,
    },
  ).catch(async (error: unknown) => {
    if (!isUnrecoverableControllerError(error)) {
      throw error;
    }
    // No reviewer pod exists yet, so ending the trial leaves nothing to release.
    await reportControllerError(run.config, error, run.scope);
    await run.confirm(site.unit);
    const { cancelled } = await readControllerSavedWork(
      run.pool,
      run.scope,
      run.action.automatic_trial_id,
    );
    await closeSavedTrial(run, trial.trial_id, cancelled);
    return undefined;
  });
};

/** The trial's own coding agent reviews it, with the same model and credential. */
const frozenAgent = (site: SavedTrialSite) => {
  const { run, trial, work } = site;
  const selected = trialForId(run.scope.execution_id, work.config, trial.trial_id);
  const agent = selected && work.config.agents[selected.coding_agent_index];
  if (run.reviewing && !agent) {
    throw new Error('Saved reviewer does not match the frozen trial.');
  }
  return agent;
};

const assertModelNonce = (
  site: SavedTrialSite,
  model: Awaited<ReturnType<typeof reviewerModel>> | null,
) => {
  if (site.run.reviewing && (!model || !/^[A-Za-z0-9_-]{43}$/u.test(model.nonce))) {
    throw new Error('The isolated reviewer rehearsal needs its scoped model nonce.');
  }
};

/**
 * Resolve a reviewed trial's reviewer agent, model credential and reviewer plan; a graded trial
 * has none. Undefined once the trial is closed.
 */
export const planSavedReviewer = async (site: SavedTrialSite) => {
  const agent = frozenAgent(site);
  const model = site.run.reviewing && agent ? await reviewerModel(site, agent) : null;
  const reviewer = model && agent ? await planReviewer(site, model, agent) : null;
  if (reviewer === undefined) {
    return undefined;
  }
  assertModelNonce(site, model);
  return { agent, model, reviewer };
};

/**
 * The per-run copy of the server plan credential a new reviewer pod reads, to exist before the
 * reviewer is planned: planning waits for it. A started trial's reviewer already has it.
 */
export const savedPlanSecret = (site: SavedTrialSite) => {
  const agent = frozenAgent(site);
  const plan = agent ? reviewerPlan(site, agent) : undefined;
  return site.run.reviewing && plan && site.trial.state === 'queued'
    ? {
        config: site.run.runtime,
        analysisId: site.trial.grade_id,
        orgId: site.run.scope.org_id,
        executionId: site.run.scope.execution_id,
        plan,
      }
    : undefined;
};
