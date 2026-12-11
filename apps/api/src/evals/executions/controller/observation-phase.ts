import { canonicalJson, toJsonValue } from '@malm/contracts';
import type {
  ControllerScope,
  LinearObservationGeneration,
  LinearObservationPhase,
  LinearObservationReceipt,
  LinearObservationRequest,
} from '@malm/eval-contracts';
import {
  LinearObservationError,
  listObservationFacts,
  optionalLinearObservationRequest,
  readLinearObservationAborted,
  readLinearObservationReceipt,
  readLinearObservationUnresolved,
} from './observation.ts';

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

/** The attempt directory and the phase whose facts are being read. */
type PhaseFacts = { directory: string; phase: LinearObservationPhase };

/** The trial scope and frozen plan every fact in one phase must belong to. */
type PhaseExpectation = { phase: LinearObservationPhase; scope: ControllerScope; plan: Plan };

const readPhaseRequests = async ({ directory, phase }: PhaseFacts) => {
  const requests: PhaseInspection['requests'] = [];
  for (const generation of generations) {
    const request = await optionalLinearObservationRequest(directory, phase, generation);
    if (request) {
      requests.push({ generation, request });
    }
  }
  return requests;
};

const readReceiptEntry = async ({ directory, phase }: PhaseFacts, match: RegExpExecArray) => {
  const generation: LinearObservationGeneration = match[2] === '2' ? 2 : 1;
  const identity = match[3];
  if (!identity) {
    return undefined;
  }
  return {
    generation,
    identity,
    receipt: await readLinearObservationReceipt(directory, { phase, generation, identity }),
  };
};

const readAbortedEntry = async ({ directory, phase }: PhaseFacts, name: string) => {
  const interrupted = abortedName.exec(name);
  if (!interrupted || interrupted[1] !== phase) {
    return undefined;
  }
  const generation: LinearObservationGeneration = interrupted[2] === '2' ? 2 : 1;
  const identity = interrupted[3];
  if (!identity) {
    return undefined;
  }
  const marker = await readLinearObservationAborted(directory, { phase, generation, identity });
  return marker ? { generation, identity, scope: marker.scope } : undefined;
};

export const inspectPhase = async (
  directory: string,
  phase: LinearObservationPhase,
): Promise<PhaseInspection> => {
  const names = await listObservationFacts(directory);
  const requests = await readPhaseRequests({ directory, phase });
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
      const entry = await readReceiptEntry({ directory, phase }, match);
      if (entry) {
        receipts.push(entry);
      }
      continue;
    }
    const marker = await readAbortedEntry({ directory, phase }, name);
    if (marker) {
      aborted.push(marker);
    }
  }
  return { requests, receipts, aborted, exits };
};

export const matches = (left: object, right: object) =>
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

/** A receipt is canonical only when its own identity-scoped request exists. */
const selectReceipt = (
  inspection: PhaseInspection,
  entry: PhaseInspection['receipts'][number],
): PhaseSelection =>
  inspection.requests.some(
    (candidate) =>
      candidate.generation === entry.generation && candidate.request.identity === entry.identity,
  )
    ? { status: 'sealed', receipt: entry.receipt }
    : { status: 'conflict' };

/** Without a receipt, reuse an unconsumed request or spend the next generation. */
const selectRead = (inspection: PhaseInspection): PhaseSelection => {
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

/** Exactly one request and its identity-scoped receipt are the canonical observation. */
export const selectPhase = (inspection: PhaseInspection): PhaseSelection => {
  if (inspection.receipts.length > 1) {
    return { status: 'conflict' };
  }
  const [entry] = inspection.receipts;
  if (entry) {
    return selectReceipt(inspection, entry);
  }
  if (inspection.requests.length === 0) {
    // A marker without its request cannot authorize a reuse.
    return inspection.aborted.length ? { status: 'conflict' } : { status: 'read', generation: 1 };
  }
  return selectRead(inspection);
};

const factConflictsWithPlan = (
  fact: LinearObservationRequest | LinearObservationReceipt,
  { phase, scope, plan }: PhaseExpectation,
) =>
  fact.phase !== phase ||
  !matches(fact.scope, scope) ||
  fact.issue_id !== plan.issue_id ||
  fact.source_sha256 !== plan.source_sha256 ||
  fact.config_sha256 !== plan.config_sha256 ||
  fact.artifact_sha256 !== plan.artifact_sha256;

/** Every fact in one phase must belong to the same trial and frozen plan. */
export const phaseFactsMatch = (inspection: PhaseInspection, expected: PhaseExpectation) => {
  for (const { request } of inspection.requests) {
    if (factConflictsWithPlan(request, expected)) {
      return false;
    }
  }
  for (const { receipt } of inspection.receipts) {
    if (factConflictsWithPlan(receipt, expected)) {
      return false;
    }
  }
  for (const marker of inspection.aborted) {
    if (
      !matches(marker.scope, expected.scope) ||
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

export type SealedObservationPair = {
  before: Extract<LinearObservationReceipt, { phase: 'before' }>;
  after: Extract<LinearObservationReceipt, { phase: 'after' }>;
};

type SealedPairInput = { directory: string; scope: ControllerScope; plan: Plan };

/** One phase's sealed receipt, or null when the phase has no facts at all. */
const readSealedPhase = async (input: SealedPairInput, phase: LinearObservationPhase) => {
  const unresolved = await readLinearObservationUnresolved(input.directory, phase);
  if (unresolved) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_UNRESOLVED',
      `The ${phase} MTEST observation is unresolved (${unresolved.reason}) and requires an operator.`,
    );
  }
  const inspection = await inspectPhase(input.directory, phase);
  if (!phaseFactsMatch(inspection, { phase, scope: input.scope, plan: input.plan })) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_CONFLICT',
      `The ${phase} MTEST observation facts conflict with the frozen trial.`,
    );
  }
  const selection = selectPhase(inspection);
  if (selection.status === 'sealed') {
    return selection.receipt;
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
};

/**
 * Reuse the two receipts a released declaring trial already sealed. Saved grading calls
 * this instead of reading Linear again: a phase with no facts is unavailable, and any
 * partial, conflicting or unresolved phase refuses the grade rather than inventing one.
 */
export const readSealedObservationPair = async (
  input: SealedPairInput,
): Promise<SealedObservationPair | null> => {
  const selected: Partial<SealedObservationPair> = {};
  for (const phase of ['before', 'after'] as const) {
    const receipt = await readSealedPhase(input, phase);
    if (!receipt) {
      return null;
    }
    if (receipt.phase === 'before') {
      selected.before = receipt;
    } else {
      selected.after = receipt;
    }
  }
  return selected.before && selected.after
    ? { before: selected.before, after: selected.after }
    : null;
};
