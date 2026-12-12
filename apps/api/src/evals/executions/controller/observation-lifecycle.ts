import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Database } from '../../../database/connection.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_QUERY_VERSION,
  linearObservationRequestSchema,
  type ControllerScope,
  type EvalConfig,
  type LinearObservationPhase,
  type LinearObservationUnresolved,
} from '@malm/eval-contracts';
import { readControllerWork, readReleasedControllerWork } from './work.ts';
import { controllerRequestedFactSchema } from './config.schema.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import {
  LinearObservationError,
  markLinearObservationUnresolved,
  readLinearObservationUnresolved,
  type LinearObservationStopBinding,
} from './observation.ts';
import { observeLinearIssue } from './observation-read.ts';
import { inspectPhase, phaseFactsMatch, selectPhase, type Plan } from './observation-phase.ts';
import { releaseBinding, type ControllerTrialRelease } from './observation-release-binding.ts';
import {
  readObservationConnection,
  resolveObservationCredential,
} from './observation-credential.ts';
import { optionalControllerFact } from './state.ts';

/** Frozen work already read by the placement path; re-reading it is unnecessary. */
export type ControllerObservationWork = Pick<
  Awaited<ReturnType<typeof readControllerWork>>,
  'config' | 'input_manifest' | 'attempt'
>;

/** The scenario block is the only signal; a read or search scenario stays inert. */
export const observationPlanFor = (
  config: EvalConfig,
  attempt: {
    scenario_id: string;
    coding_agent_index: number;
    repetition: number;
  },
) => {
  const scenario = config.scenarios.find((entry) => entry.id === attempt.scenario_id);
  const observation = scenario && 'observation' in scenario ? scenario.observation : undefined;
  if (!observation) {
    return undefined;
  }
  const allocation = observation.allocations.find(
    (entry) =>
      entry.agent_index === attempt.coding_agent_index && entry.repetition === attempt.repetition,
  );
  if (!allocation) {
    throw new Error('This trial has no frozen MTEST observation allocation.');
  }
  return { issue_id: allocation.issue_id };
};

const failPhase = async (
  directory: string,
  unresolved: Pick<LinearObservationUnresolved, 'phase' | 'scope' | 'reason'>,
): Promise<never> => {
  const { phase } = unresolved;
  const existing = await readLinearObservationUnresolved(directory, phase);
  const marker = existing ?? (await markLinearObservationUnresolved(directory, unresolved));
  throw new LinearObservationError(
    'LINEAR_OBSERVATION_UNRESOLVED',
    `The ${phase} MTEST observation is unresolved (${marker.reason}) and requires an operator.`,
  );
};

const settlePhase = async (
  config: ExecutionControllerConfig,
  pool: Database,
  input: {
    directory: string;
    scope: ControllerScope;
    phase: LinearObservationPhase;
    plan: Plan;
    evaluation: EvalConfig;
    scenario_id: string;
    binding?: LinearObservationStopBinding;
    signal: AbortSignal;
  },
) => {
  const { directory, scope, phase, plan, evaluation, scenario_id, binding, signal } = input;
  const unresolved = await readLinearObservationUnresolved(directory, phase);
  if (unresolved) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_UNRESOLVED',
      `The ${phase} MTEST observation is unresolved (${unresolved.reason}) and requires an operator.`,
    );
  }
  const inspection = await inspectPhase(directory, phase);
  if (!phaseFactsMatch(inspection, { phase, scope, plan })) {
    return failPhase(directory, { phase, scope, reason: 'RECEIPT_CONFLICT' });
  }
  const selection = selectPhase(inspection);
  if (selection.status === 'sealed') {
    return selection.receipt;
  }
  if (selection.status === 'read') {
    const request =
      selection.request ??
      linearObservationRequestSchema.parse({
        protocol: 'linear_mtest_inspection_request_v2',
        phase,
        generation: selection.generation,
        scope,
        identity: randomUUID(),
        issue_id: plan.issue_id,
        source_sha256: plan.source_sha256,
        config_sha256: plan.config_sha256,
        artifact_sha256: plan.artifact_sha256,
        query_version: MTEST_LINEAR_QUERY_VERSION,
        document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
      });
    const connection = await readObservationConnection(pool, scope, {
      evaluation,
      scenarioId: scenario_id,
    }).catch((error) => {
      throw new LinearObservationError(
        'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE',
        'The pinned Linear read secret is unavailable.',
        { cause: error },
      );
    });
    const credential = await resolveObservationCredential(config, {
      scope,
      evaluation,
      ...connection,
    });
    return observeLinearIssue(
      config,
      { directory, request, credential, ...(binding ? { binding } : {}) },
      signal,
    );
  }
  if (selection.status === 'exhausted') {
    return failPhase(directory, { phase, scope, reason: 'READ_EXHAUSTED' });
  }
  return failPhase(directory, { phase, scope, reason: 'RECEIPT_CONFLICT' });
};

/**
 * Baseline: strictly after the launch pin and before the create request or the
 * start grant. A failure here means no external launch is issued.
 */
export const observeBeforeLaunch = async (
  config: ExecutionControllerConfig,
  pool: Database,
  input: {
    scope: ControllerScope;
    directory: string;
    signal: AbortSignal;
    work?: ControllerObservationWork | undefined;
  },
) => {
  const { scope, directory, signal, work } = input;
  // The placement path already holds this member's frozen work; only direct
  // callers need the extra read. `pinTrialLaunch` re-validates ownership first.
  const frozen = work ?? (await readControllerWork(pool, scope));
  try {
    const planned = observationPlanFor(frozen.config, frozen.attempt);
    if (!planned) {
      return null;
    }
    const requested = await optionalControllerFact(
      join(directory, 'runtime-requested.json'),
      controllerRequestedFactSchema,
    );
    return await settlePhase(config, pool, {
      directory,
      scope,
      phase: 'before',
      plan: {
        issue_id: planned.issue_id,
        source_sha256: frozen.input_manifest.sha256,
        config_sha256: canonicalJson(toJsonValue(frozen.config)).hash,
        artifact_sha256: requested?.artifact_sha256 ?? config.CONTROLLER_RUNTIME_SHA256,
      },
      evaluation: frozen.config,
      scenario_id: frozen.attempt.scenario_id,
      signal,
    });
  } catch (error) {
    // Every baseline failure is a coded per-member denial, not a group abort.
    if (signal.aborted || error instanceof LinearObservationError) {
      throw error;
    }
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_CONFLICT',
      'The baseline observation failed closed.',
      { cause: error },
    );
  }
};

/** The sealed baseline the final read must match, or undefined when it does not. */
const readSealedBaseline = async (
  directory: string,
  planned: NonNullable<ReturnType<typeof observationPlanFor>>,
  work: ControllerObservationWork,
) => {
  const before = await inspectPhase(directory, 'before');
  const selected = selectPhase(before);
  if (selected.status !== 'sealed') {
    return undefined;
  }
  const sealed = selected.receipt;
  if (
    sealed.phase !== 'before' ||
    sealed.issue_id !== planned.issue_id ||
    sealed.source_sha256 !== work.input_manifest.sha256 ||
    sealed.config_sha256 !== canonicalJson(toJsonValue(work.config)).hash
  ) {
    return undefined;
  }
  return sealed;
};

/**
 * Final read: strictly after the committed whole-pod stop and before the release
 * acknowledgement that enqueues the judge. It binds the read to that proof.
 */
export const observeAfterRelease = async (
  config: ExecutionControllerConfig,
  pool: Database,
  input: {
    scope: ControllerScope;
    released: ControllerTrialRelease;
    directory: string;
    signal: AbortSignal;
  },
) => {
  const { scope, released, directory, signal } = input;
  if (!released.capture.release_receipt_pending) {
    return null;
  }
  // Decide from the frozen config, not from the facts left on disk: a declaring
  // trial with no sealed baseline must not be acknowledged.
  const work = await readReleasedControllerWork(pool, scope);
  let planned: ReturnType<typeof observationPlanFor>;
  try {
    planned = observationPlanFor(work.config, work.attempt);
  } catch {
    return failPhase(directory, { phase: 'after', scope, reason: 'RELEASE_MISMATCH' });
  }
  if (!planned) {
    return null;
  }
  const sealed = await readSealedBaseline(directory, planned, work);
  if (!sealed) {
    return failPhase(directory, { phase: 'after', scope, reason: 'RELEASE_MISMATCH' });
  }
  const binding = releaseBinding(released, sealed);
  if (!binding) {
    return failPhase(directory, { phase: 'after', scope, reason: 'RELEASE_MISMATCH' });
  }
  return settlePhase(config, pool, {
    directory,
    scope,
    phase: 'after',
    plan: {
      issue_id: sealed.issue_id,
      source_sha256: sealed.source_sha256,
      config_sha256: sealed.config_sha256,
      artifact_sha256: sealed.artifact_sha256,
    },
    evaluation: work.config,
    scenario_id: work.attempt.scenario_id,
    binding,
    signal,
  });
};
