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
  type LinearObservationGeneration,
  type LinearObservationPhase,
  type LinearObservationReceipt,
  type LinearObservationRequest,
} from '@malm/eval-contracts';
import { readControllerWork, readReleasedControllerWork } from './work.ts';
import { controllerRequestedFactSchema } from './config.schema.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import {
  LinearObservationError,
  listObservationFacts,
  markLinearObservationUnresolved,
  observeLinearIssue,
  optionalLinearObservationRequest,
  readLinearObservationAborted,
  readLinearObservationReceipt,
  readLinearObservationUnresolved,
  type LinearObservationStopBinding,
} from './observation.ts';
import {
  readObservationConnection,
  resolveObservationCredential,
} from './observation-credential.ts';
import { optionalControllerFact } from './state.ts';

const generations = [1, 2] as const;
const identityPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const receiptName = new RegExp(
  `^observation-(before|after)-([12])-(${identityPattern})\\.json$`,
  'u',
);
const abortedName = new RegExp(
  `^observation-(before|after)-([12])-aborted-(${identityPattern})\\.json$`,
  'u',
);
const exitName = new RegExp(`^observation-exit-(${identityPattern})\\.json$`, 'u');

/** Frozen work already read by the placement path; re-reading it is unnecessary. */
export type ControllerObservationWork = Pick<
  Awaited<ReturnType<typeof readControllerWork>>,
  'config' | 'input_manifest' | 'attempt'
>;

export type Plan = {
  issue_id: string;
  source_sha256: string;
  config_sha256: string;
  artifact_sha256: string;
};

type PhaseInspection = {
  requests: Array<{
    generation: LinearObservationGeneration;
    request: LinearObservationRequest;
  }>;
  receipts: Array<{
    generation: LinearObservationGeneration;
    identity: string;
    receipt: LinearObservationReceipt;
  }>;
  aborted: Array<{
    generation: LinearObservationGeneration;
    identity: string;
    scope: ControllerScope;
  }>;
  exits: Set<string>;
};

type PhaseSelection =
  | { status: 'sealed'; receipt: LinearObservationReceipt }
  | {
      status: 'read';
      generation: LinearObservationGeneration;
      request?: LinearObservationRequest;
    }
  | { status: 'conflict' }
  | { status: 'exhausted' };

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

const inspectPhase = async (
  directory: string,
  phase: LinearObservationPhase,
): Promise<PhaseInspection> => {
  const names = await listObservationFacts(directory);
  const requests: PhaseInspection['requests'] = [];
  for (const generation of generations) {
    const request = await optionalLinearObservationRequest(directory, phase, generation);
    if (request) {
      requests.push({ generation, request });
    }
  }
  const receipts: PhaseInspection['receipts'] = [];
  const aborted: PhaseInspection['aborted'] = [];
  const exits = new Set<string>();
  for (const name of names) {
    const exit = exitName.exec(name);
    if (exit?.[1]) {
      exits.add(exit[1]);
    }
    const match = receiptName.exec(name);
    if (match && match[1] === phase) {
      const generation: LinearObservationGeneration = match[2] === '2' ? 2 : 1;
      const identity = match[3];
      if (identity) {
        receipts.push({
          generation,
          identity,
          receipt: await readLinearObservationReceipt(directory, phase, generation, identity),
        });
      }
      continue;
    }
    const interrupted = abortedName.exec(name);
    if (interrupted && interrupted[1] === phase) {
      const generation: LinearObservationGeneration = interrupted[2] === '2' ? 2 : 1;
      const identity = interrupted[3];
      if (identity) {
        const marker = await readLinearObservationAborted(directory, phase, generation, identity);
        if (marker) {
          aborted.push({ generation, identity, scope: marker.scope });
        }
      }
    }
  }
  return { requests, receipts, aborted, exits };
};

const matches = (left: object, right: object) =>
  canonicalJson(toJsonValue(left)).hash === canonicalJson(toJsonValue(right)).hash;

/**
 * A shutdown abort after the request and before any child exit did not consume
 * the read; reuse that exact request. An exit diagnostic proves an attempt.
 */
const unconsumedAbort = (
  inspection: PhaseInspection,
  generation: LinearObservationGeneration,
  identity: string,
) =>
  !inspection.exits.has(identity) &&
  inspection.aborted.some(
    (candidate) => candidate.generation === generation && candidate.identity === identity,
  );

/** Exactly one request and its identity-scoped receipt are the canonical observation. */
const selectPhase = (inspection: PhaseInspection): PhaseSelection => {
  if (inspection.receipts.length > 1) {
    return { status: 'conflict' };
  }
  const [entry] = inspection.receipts;
  if (entry) {
    const request = inspection.requests.find(
      (candidate) =>
        candidate.generation === entry.generation && candidate.request.identity === entry.identity,
    );
    if (!request) {
      return { status: 'conflict' };
    }
    return { status: 'sealed', receipt: entry.receipt };
  }
  if (inspection.requests.length === 0) {
    // A marker without its request cannot authorize a reuse.
    return inspection.aborted.length ? { status: 'conflict' } : { status: 'read', generation: 1 };
  }
  const first = inspection.requests.find((candidate) => candidate.generation === 1);
  const second = inspection.requests.find((candidate) => candidate.generation === 2);
  if (first && !second) {
    return unconsumedAbort(inspection, 1, first.request.identity)
      ? { status: 'read', generation: 1, request: first.request }
      : { status: 'read', generation: 2 };
  }
  if (first && second && unconsumedAbort(inspection, 2, second.request.identity)) {
    return { status: 'read', generation: 2, request: second.request };
  }
  return { status: 'exhausted' };
};

const failPhase = async (
  directory: string,
  phase: LinearObservationPhase,
  scope: ControllerScope,
  reason: 'RECEIPT_CONFLICT' | 'READ_EXHAUSTED' | 'RELEASE_MISMATCH',
): Promise<never> => {
  const existing = await readLinearObservationUnresolved(directory, phase);
  const marker =
    existing ?? (await markLinearObservationUnresolved(directory, phase, scope, reason));
  throw new LinearObservationError(
    'LINEAR_OBSERVATION_UNRESOLVED',
    `The ${phase} MTEST observation is unresolved (${marker.reason}) and requires an operator.`,
  );
};

/** Every fact in one phase must belong to the same trial and frozen plan. */
const phaseFactsMatch = (
  inspection: PhaseInspection,
  phase: LinearObservationPhase,
  scope: ControllerScope,
  plan: Plan,
) => {
  for (const { request } of inspection.requests) {
    if (
      request.phase !== phase ||
      !matches(request.scope, scope) ||
      request.issue_id !== plan.issue_id ||
      request.source_sha256 !== plan.source_sha256 ||
      request.config_sha256 !== plan.config_sha256 ||
      request.artifact_sha256 !== plan.artifact_sha256
    ) {
      return false;
    }
  }
  for (const { receipt } of inspection.receipts) {
    if (
      receipt.phase !== phase ||
      !matches(receipt.scope, scope) ||
      receipt.issue_id !== plan.issue_id ||
      receipt.source_sha256 !== plan.source_sha256 ||
      receipt.config_sha256 !== plan.config_sha256 ||
      receipt.artifact_sha256 !== plan.artifact_sha256
    ) {
      return false;
    }
  }
  for (const marker of inspection.aborted) {
    if (
      !matches(marker.scope, scope) ||
      !inspection.requests.some(
        (request) =>
          request.generation === marker.generation && request.request.identity === marker.identity,
      )
    ) {
      return false;
    }
  }
  return true;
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
  if (!phaseFactsMatch(inspection, phase, scope, plan)) {
    return failPhase(directory, phase, scope, 'RECEIPT_CONFLICT');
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
    const connection = await readObservationConnection(pool, scope, evaluation, scenario_id).catch(
      (error) => {
        throw new LinearObservationError(
          'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE',
          'The pinned Linear read connection is unavailable.',
          { cause: error },
        );
      },
    );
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
    return failPhase(directory, phase, scope, 'READ_EXHAUSTED');
  }
  return failPhase(directory, phase, scope, 'RECEIPT_CONFLICT');
};

/**
 * Baseline: strictly after the launch pin and before the create request or the
 * start grant. A failure here means no external launch is issued.
 */
export const observeBeforeLaunch = async (
  config: ExecutionControllerConfig,
  pool: Database,
  scope: ControllerScope,
  directory: string,
  signal: AbortSignal,
  work?: ControllerObservationWork,
) => {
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

/** The committed release fields the final read binds to; a superset is accepted. */
export type ControllerTrialRelease = {
  capture: {
    release_receipt_pending?: boolean | undefined;
    manifest: {
      release_hash: string;
      config_sha256: string;
      input_sha256: string;
    } | null;
    sha256: string | null;
    stop_proof: { identity: object; observed_at: string } | null;
  };
  proof: {
    acknowledgement_sha256: string;
    identity: object;
    observed_at: string;
  };
  status: string;
};

/**
 * Final read: strictly after the committed whole-pod stop and before the release
 * acknowledgement that enqueues the judge. It binds the read to that proof.
 */
export const observeAfterRelease = async (
  config: ExecutionControllerConfig,
  pool: Database,
  scope: ControllerScope,
  released: ControllerTrialRelease,
  directory: string,
  signal: AbortSignal,
) => {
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
    return failPhase(directory, 'after', scope, 'RELEASE_MISMATCH');
  }
  if (!planned) {
    return null;
  }
  const before = await inspectPhase(directory, 'before');
  const selected = selectPhase(before);
  if (selected.status !== 'sealed') {
    return failPhase(directory, 'after', scope, 'RELEASE_MISMATCH');
  }
  const sealed = selected.receipt;
  if (
    sealed.phase !== 'before' ||
    sealed.issue_id !== planned.issue_id ||
    sealed.source_sha256 !== work.input_manifest.sha256 ||
    sealed.config_sha256 !== canonicalJson(toJsonValue(work.config)).hash
  ) {
    return failPhase(directory, 'after', scope, 'RELEASE_MISMATCH');
  }
  const { capture, proof } = released;
  const manifest = capture.manifest;
  const stop = capture.stop_proof;
  if (
    !manifest ||
    !capture.sha256 ||
    !stop ||
    !matches(stop.identity, proof.identity) ||
    proof.acknowledgement_sha256 !== capture.sha256 ||
    Date.parse(stop.observed_at) > Date.parse(proof.observed_at) ||
    manifest.release_hash !== sealed.artifact_sha256 ||
    manifest.config_sha256 !== sealed.config_sha256 ||
    manifest.input_sha256 !== sealed.source_sha256
  ) {
    return failPhase(directory, 'after', scope, 'RELEASE_MISMATCH');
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
    binding: {
      capture_sha256: capture.sha256,
      stop_proof_sha256: canonicalJson(toJsonValue(stop)).hash,
      pod_identity_sha256: canonicalJson(toJsonValue(proof.identity)).hash,
      release_acknowledgement_sha256: proof.acknowledgement_sha256,
      stopped_at: stop.observed_at,
      released_at: proof.observed_at,
    },
    signal,
  });
};

export type SealedObservationPair = {
  before: Extract<LinearObservationReceipt, { phase: 'before' }>;
  after: Extract<LinearObservationReceipt, { phase: 'after' }>;
};

/**
 * Reuse the two receipts a released declaring trial already sealed. Saved grading calls
 * this instead of reading Linear again: a phase with no facts is unavailable, and any
 * partial, conflicting or unresolved phase refuses the grade rather than inventing one.
 */
export const readSealedObservationPair = async (input: {
  directory: string;
  scope: ControllerScope;
  plan: Plan;
}): Promise<SealedObservationPair | null> => {
  const selected: Partial<SealedObservationPair> = {};
  for (const phase of ['before', 'after'] as const) {
    const unresolved = await readLinearObservationUnresolved(input.directory, phase);
    if (unresolved) {
      throw new LinearObservationError(
        'LINEAR_OBSERVATION_UNRESOLVED',
        `The ${phase} MTEST observation is unresolved (${unresolved.reason}) and requires an operator.`,
      );
    }
    const inspection = await inspectPhase(input.directory, phase);
    if (!phaseFactsMatch(inspection, phase, input.scope, input.plan)) {
      throw new LinearObservationError(
        'LINEAR_OBSERVATION_CONFLICT',
        `The ${phase} MTEST observation facts conflict with the frozen trial.`,
      );
    }
    const selection = selectPhase(inspection);
    if (selection.status === 'sealed') {
      if (selection.receipt.phase === 'before') {
        selected.before = selection.receipt;
      } else {
        selected.after = selection.receipt;
      }
      continue;
    }
    if (
      selection.status === 'read' &&
      inspection.requests.length === 0 &&
      inspection.receipts.length === 0 &&
      inspection.aborted.length === 0
    ) {
      return null;
    }
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_CONFLICT',
      `The ${phase} MTEST observation is not sealed.`,
    );
  }
  return selected.before && selected.after
    ? { before: selected.before, after: selected.after }
    : null;
};
