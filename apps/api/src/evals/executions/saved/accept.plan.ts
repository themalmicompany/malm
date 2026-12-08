import { v7 as randomUUID } from 'uuid';
import type { Transaction } from '../../../database/connection.ts';
import { executionResourcesFor } from '../admission.ts';
import { executionResourcesSchema, workRequestSchema } from '@malm/eval-contracts';
import { admissionCodes, refusal } from './accept.refusal.ts';
import { readReviewSourceStates } from './accept.reads.ts';
import type {
  AdmissionContext,
  AdmissionPlan,
  SavedAction,
  SavedAllocation,
} from './accept.types.ts';

const savedResources = (action: SavedAction, selected: number) =>
  executionResourcesSchema.parse({
    concurrency: 1,
    cpu_millis: action === 'judge' ? 2500 : 500,
    memory_mib: action === 'judge' ? 2816 : 768,
    disk_mib: action === 'render' ? 128 : 256 * selected,
    pids: action === 'judge' ? 256 : 192,
    timeout_seconds: 0,
    model_calls: 0,
    model_tokens: 0,
  });

// A rerun launches task pods, so it takes the submit profile, not the saved-action profile
// the current request may carry after grade, review or render.
export const rerunResources = (config: AdmissionContext['row']['config'], selected: number) =>
  executionResourcesSchema.parse(executionResourcesFor(config, selected));

/** The next attempt of every selected trial, from the locked attempt it follows. */
export const planRerun = (ctx: AdmissionContext): AdmissionPlan => {
  const { row, body, locked } = ctx;
  const codes = admissionCodes('rerun');
  const allocated = body.trials.map((trial) => {
    const attempt = locked.find(
      (candidate) => candidate.trial_id === trial.trial_id && candidate.attempt === trial.attempt,
    );
    const scenarioId = row.config.scenarios[attempt?.scenario_index ?? -1]?.id;
    if (!attempt || !scenarioId) {
      throw refusal(codes, 'selection');
    }
    return {
      trial_id: trial.trial_id,
      attempt: trial.attempt + 1,
      scenario_id: scenarioId,
      coding_agent_index: attempt.agent_index,
      repetition: attempt.repetition,
    };
  });
  const resources = rerunResources(row.config, body.trials.length);
  const work = workRequestSchema.parse({
    request_id: body.request_id,
    request_hash: ctx.hash,
    action: 'rerun',
    action_revision: body.expected_revision + 1,
    state: 'queued',
    requested_by: ctx.actor,
    requested_at: ctx.requestedAt,
    baseline: ctx.baseline,
    ...(ctx.traceparent ? { traceparent: ctx.traceparent } : {}),
    rerun_trials: allocated,
  });
  return { work, resources, kind: 'rerun', savedAllocations: [] };
};

const readSources = async (client: Transaction, ctx: AdmissionContext, action: SavedAction) =>
  action === 'judge'
    ? new Map(
        (await readReviewSourceStates(client, ctx.scope, ctx.body.trials)).map((source) => [
          `${source.trial_id}:${String(source.attempt)}`,
          source.source_state,
        ]),
      )
    : new Map<string, { path: string; sha256: string } | null>();

/** One new grade, render or review revision per selected trial. */
export const planSaved = async (
  client: Transaction,
  ctx: AdmissionContext,
  action: SavedAction,
): Promise<AdmissionPlan> => {
  const { body } = ctx;
  const codes = admissionCodes(action);
  const sources = await readSources(client, ctx, action);
  const allocated: SavedAllocation[] = body.trials.map((trial) => {
    const sourceState = sources.get(`${trial.trial_id}:${String(trial.attempt)}`);
    if (action === 'judge' && !sourceState) {
      throw refusal(codes, 'selection');
    }
    return {
      trial_id: trial.trial_id,
      attempt: trial.attempt,
      grade_id: randomUUID(),
      created_at: ctx.requestedAt,
      ...(sourceState ? { source_state: sourceState } : {}),
    };
  });
  const work = workRequestSchema.parse({
    request_id: body.request_id,
    request_hash: ctx.hash,
    action,
    action_revision: body.expected_revision + 1,
    state: 'queued',
    requested_by: ctx.actor,
    requested_at: ctx.requestedAt,
    baseline: ctx.baseline,
    ...(ctx.traceparent ? { traceparent: ctx.traceparent } : {}),
    grading_revisions: allocated.map(({ grade_id, ...revision }) => ({
      ...revision,
      grade_id: grade_id,
    })),
  });
  return {
    work,
    resources: savedResources(action, body.trials.length),
    kind: action === 'judge' ? 'review' : action,
    savedAllocations: allocated,
  };
};
