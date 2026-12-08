import { evaluations } from '../database/tables/evaluations.ts';
import { and, eq, sql } from 'drizzle-orm';
import { ApiError, canonicalJson, toJsonValue } from '@malm/contracts';
import type { EvalAgent, executionSubmissionSchema } from '@malm/eval-contracts';
import {
  resolveReviewAgent,
  inputManifestSchema,
  sealTrialSelection,
  trialSelectionBatch,
  executionResourcesSchema,
} from '@malm/eval-contracts';
import {
  executionResourcesFor,
  executionCredentialReadiness,
  noReviewModelMessage,
  modelAccessBlockers,
  requireDeclaredSource,
  requireSupportedProfile,
} from './admission.ts';
import { readInitialSubmissionReplay } from './history/replay.ts';
import { definitionRowSchema, inputVersionRowSchema } from './records.schema.ts';
import { recordAdmittedExecution } from './records.ts';
import { v4 as randomUUID } from 'uuid';

import type { ObjectStore } from '@malm/object-storage';
import type { z } from 'zod';
import type { TenantTransaction } from '../database/client.ts';

type SubmissionBody = z.infer<typeof executionSubmissionSchema>;
type Definition = z.infer<typeof definitionRowSchema>;
type InputRef = NonNullable<Definition['input_manifest']>;

/** Accept plan auth only on a local server; it applies to the evaluation's Claude Code agents. */
export const assertPlanAuthSubmission = ({
  body,
  localPlanSecrets,
  config,
  reviewModels,
}: {
  body: Pick<SubmissionBody, 'auth'>;
  localPlanSecrets: boolean;
  config: {
    agents: readonly EvalAgent[];
    scenarios: readonly { expectations?: readonly unknown[] | undefined }[];
  };
  reviewModels: readonly string[] | undefined;
}): boolean => {
  const planAuth = body.auth?.method === 'claude-plan';
  if (!planAuth) {
    return false;
  }
  if (!localPlanSecrets) {
    throw new ApiError(
      400,
      'TRIAL_PLAN_UNSUPPORTED',
      'Claude plan authentication is available only on a local Malm server started by malm server up. Connect an API key for Malm Cloud execution.',
    );
  }
  const claude = config.agents.find((agent) => agent.kind === 'claude');
  if (!claude) {
    throw new ApiError(
      400,
      'TRIAL_PLAN_UNSUPPORTED',
      'Claude plan authentication requires an evaluation with at least one Claude Code agent. Other agents keep using their provider API keys.',
    );
  }
  // Reviewer pods get no plan Secret, so an AI review needs a provider route for any served review model.
  if (
    config.scenarios.some((scenario) => (scenario.expectations?.length ?? 0) > 0) &&
    !resolveReviewAgent(claude, reviewModels, true)
  ) {
    throw new ApiError(400, 'TRIAL_PLAN_REVIEW_UNSUPPORTED', noReviewModelMessage('expectations'));
  }
  return true;
};

export type SubmissionRequest = {
  tenant: TenantTransaction;
  store: Pick<ObjectStore, 'verify' | 'readJson'>;
  bucket: string;
  orgId: string;
  evaluationId: string;
  body: SubmissionBody;
  acceptedTrace?: string | undefined;
  options?: {
    localPlanSecrets?: boolean;
    executionModels?: readonly string[];
    reviewModels?: readonly string[];
  };
};

const staleInputs = (message: string) => new ApiError(409, 'EVALUATION_INPUTS_STALE', message);

const submissionHash = (body: SubmissionBody) =>
  canonicalJson(
    toJsonValue({
      ...body,
      ...(body.trials ? { trials: [...body.trials].sort() } : {}),
    }),
  ).hash;

const readDefinition = (tenant: TenantTransaction, evaluationId: string) =>
  tenant(async (client, org) => {
    const result = await client
      .select({
        config: evaluations.config,
        revision: evaluations.revision,
        input_manifest: evaluations.inputs,
      })
      .from(evaluations)
      .where(and(eq(evaluations.org_id, org.id), eq(evaluations.id, evaluationId)));
    if (!result.length) {
      throw new ApiError(404, 'NOT_FOUND', 'Evaluation not found.');
    }
    return definitionRowSchema.parse(result[0]);
  });

const requireSealedInputs = (definition: Definition, body: SubmissionBody): InputRef => {
  const ref = definition.input_manifest;
  if (
    !ref ||
    ref.revision !== body.expected_revision ||
    definition.revision !== body.expected_revision ||
    ref.sha256 !== body.input_sha256
  ) {
    throw staleInputs('Seal the current evaluation inputs before submission.');
  }
  return ref;
};

const requireAdmissible = async (request: SubmissionRequest, definition: Definition) => {
  const { tenant, body, options } = request;
  requireSupportedProfile(definition.config);
  const planAuth = assertPlanAuthSubmission({
    body,
    localPlanSecrets: options?.localPlanSecrets === true,
    config: definition.config,
    reviewModels: options?.reviewModels,
  });
  const { blockers: credentialBlockers } = await tenant((client) =>
    executionCredentialReadiness(client, definition.config),
  );
  const blockers = [
    ...modelAccessBlockers(options?.executionModels, definition.config),
    ...credentialBlockers,
  ];
  if (blockers[0]) {
    throw new ApiError(409, blockers[0].code, blockers[0].message);
  }
  return planAuth;
};

const requireVerifiedManifest = async (
  request: SubmissionRequest,
  definition: Definition,
  ref: InputRef,
) => {
  const { store, bucket, orgId, evaluationId, body } = request;
  await store.verify({ bucket, ...ref });
  const manifest = await store.readJson({ bucket, key: ref.key }, inputManifestSchema);
  if (
    manifest.org_id !== orgId ||
    manifest.evaluation_id !== evaluationId ||
    manifest.revision !== body.expected_revision
  ) {
    throw staleInputs('Input manifest does not match the evaluation.');
  }
  requireDeclaredSource(definition.config, manifest);
};

const selectTrials = (
  id: string,
  config: Definition['config'],
  requested: SubmissionBody['trials'],
) => {
  let selection: ReturnType<typeof sealTrialSelection>;
  try {
    selection = sealTrialSelection(config, requested);
  } catch {
    throw new ApiError(
      400,
      'EXECUTION_SELECTION_INVALID',
      'Select unique trials from the saved evaluation within its metadata allowance.',
    );
  }
  const trials =
    selection.count > 64
      ? []
      : trialSelectionBatch(id, config, selection, 0, 64).map(
          ({ trial_id, scenario_id, coding_agent_index, repetition, attempt }) => ({
            trial_id,
            scenario_id,
            coding_agent_index,
            repetition,
            attempt,
          }),
        );
  return { selection, trials };
};

type Admission = {
  id: string;
  hash: string;
  definition: Definition;
  ref: InputRef;
  planAuth: boolean;
  reviewAgents: (ReturnType<typeof resolveReviewAgent> | null)[];
  selection: ReturnType<typeof sealTrialSelection>;
  trials: ReturnType<typeof selectTrials>['trials'];
};

const insertAdmission = (request: SubmissionRequest, admission: Admission) => {
  const { tenant, evaluationId, body, acceptedTrace } = request;
  const { id, hash, definition, ref, planAuth, reviewAgents, selection, trials } = admission;
  return tenant(async (client, org, actor) => {
    const result = await client
      .select({ revision: evaluations.revision, input_manifest: evaluations.inputs })
      .from(evaluations)
      .where(and(eq(evaluations.org_id, org.id), eq(evaluations.id, evaluationId)))
      .for('update');
    // The evaluation lock serializes same-evaluation submissions, so a concurrent
    // request that won the race is visible here before this transaction inserts.
    const existing = await readInitialSubmissionReplay(client, org.id, body.request_id, hash);
    if (existing) {
      return existing;
    }
    const version = inputVersionRowSchema.parse(result[0]);
    if (
      version.revision !== body.expected_revision ||
      version.input_manifest?.sha256 !== ref.sha256
    ) {
      throw staleInputs('Evaluation changed during verification.');
    }
    const { blockers: changedCredentials } = await executionCredentialReadiness(
      client,
      definition.config,
    );
    if (changedCredentials[0]) {
      throw new ApiError(409, changedCredentials[0].code, changedCredentials[0].message);
    }
    const resources = executionResourcesSchema.parse(
      executionResourcesFor(definition.config, selection.count),
    );
    const work = {
      request_id: body.request_id,
      request_hash: hash,
      action: 'execute',
      action_revision: 1,
      state: 'queued',
      requested_by: actor,
      requested_at: new Date().toISOString(),
      ...(acceptedTrace ? { traceparent: acceptedTrace } : {}),
    };
    const storedSelection = { manifest: selection, trials };
    // One row per thing: the execution, its accepted request, and its controller state.
    await client.execute(sql`INSERT INTO malm.executions
      (id, org_id, evaluation_id, config, inputs, selection, status, uses_plan_auth, review_agents,
       current_request_id, created_by_kind, created_by_id, is_materialized, materialized_count)
      VALUES (${id}::uuid, ${org.id}::uuid, ${evaluationId}::uuid,
        ${JSON.stringify(definition.config)}::jsonb, ${JSON.stringify(ref)}::jsonb,
        ${JSON.stringify(storedSelection)}::jsonb, 'queued', ${planAuth},
        ${JSON.stringify(reviewAgents)}::jsonb, ${body.request_id}::uuid, ${actor.kind}, ${actor.id}, false, 0)`);
    await client.execute(sql`INSERT INTO malm.execution_requests
      (id, execution_id, org_id, kind, request, resources, request_sha256)
      VALUES (${body.request_id}::uuid, ${id}::uuid, ${org.id}::uuid, 'submit',
        ${JSON.stringify(work)}::jsonb, ${JSON.stringify(resources)}::jsonb, ${hash})`);
    return recordAdmittedExecution(client, org.id, evaluationId, id);
  });
};

/** Accept once in SQL before the transport sends a best-effort queue notice. */
export const submitExecution = async (request: SubmissionRequest) => {
  const { tenant, evaluationId, body, options } = request;
  const hash = submissionHash(body);
  const previous = await tenant((client, org) =>
    readInitialSubmissionReplay(client, org.id, body.request_id, hash),
  );
  if (previous) {
    return previous;
  }
  const definition = await readDefinition(tenant, evaluationId);
  const ref = requireSealedInputs(definition, body);
  const planAuth = await requireAdmissible(request, definition);
  await requireVerifiedManifest(request, definition, ref);
  const id = randomUUID();
  const { selection, trials } = selectTrials(id, definition.config, body.trials);
  const reviewAgents = definition.config.agents.map(
    (agent) =>
      resolveReviewAgent(agent, options?.reviewModels, planAuth && agent.kind === 'claude') ?? null,
  );
  return insertAdmission(request, {
    id,
    hash,
    definition,
    ref,
    planAuth,
    reviewAgents,
    selection,
    trials,
  });
};
