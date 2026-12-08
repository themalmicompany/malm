import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import { enumerateTrials, runRecordSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { digest } from './files.ts';
import type { inventory } from './inventory.ts';
import { invalid } from './scope.ts';
import type { CaptureScope } from './scope.ts';

type Files = ReturnType<typeof inventory>;
type Execution = z.infer<typeof runRecordSchema>;
type Matrix = NonNullable<Execution['trials']>;

/** The execution record as frozen for this capture, and what its redaction values cover. */
export type CaptureExecution = {
  execution: Execution;
  rawDiagnostics: boolean;
  ephemeral: Set<string>;
};

const readRecord = async (scope: CaptureScope, files: Files) =>
  scope.group
    ? runRecordSchema.parse(
        parseJson((await files.source.read('execution.json'))?.toString('utf8') ?? 'null'),
      )
    : await files.json('execution.json', runRecordSchema);

const foreignRecord = (identity: CaptureScope['identity'], execution: Execution) =>
  execution.execution_id !== identity.execution_id ||
  execution.evaluation_id !== identity.evaluation_id ||
  canonicalJson(toJsonValue(execution.config)).hash !== identity.config_sha256 ||
  canonicalJson(toJsonValue(execution.candidate)).hash !== identity.preparation_sha256;

const foreignExecution = (scope: CaptureScope, execution: Execution) => {
  const { identity } = scope;
  return (
    foreignRecord(identity, execution) ||
    (!scope.group && identity.status === 'completed' && execution.status !== 'completed') ||
    !isDeepStrictEqual(
      [...(execution.selected_trial_ids ?? [])].sort(),
      (scope.group ?? scope.request.selected_trials).map((trial) => trial.trial_id).sort(),
    )
  );
};

const checkFrozenSelection = (scope: CaptureScope, matrix: Matrix) => {
  for (const selected of scope.request.selected_trials) {
    const frozen = matrix.find((trial) => trial.trial_id === selected.trial_id);
    if (
      !frozen ||
      frozen.scenario_id !== selected.scenario_id ||
      frozen.coding_agent_index !== selected.coding_agent_index ||
      frozen.repetition !== selected.repetition
    ) {
      throw invalid();
    }
  }
};

/** A runtime group shares one execution record; each member keeps only its own trial's view. */
const memberView = (scope: CaptureScope, execution: Execution, matrix: Matrix) => {
  const { identity, groupTrial: selected } = scope;
  if (
    !selected ||
    !('trial_id' in identity) ||
    selected.trial_id !== identity.trial_id ||
    selected.attempt !== identity.attempt
  ) {
    throw invalid();
  }
  return runRecordSchema.parse({
    ...execution,
    status: identity.status === 'unknown' ? 'running' : identity.status,
    trials: matrix.filter((trial) => trial.trial_id === selected.trial_id),
    selected_trial_ids: [selected.trial_id],
    failure: undefined,
    finished_at: undefined,
    finalization_errors: undefined,
    grading_errors: undefined,
  });
};

/** Reads execution.json, checks it against the owned scope and freezes this capture's view. */
export const captureExecution = async (
  scope: CaptureScope,
  files: Files,
): Promise<CaptureExecution> => {
  const { request, identity } = scope;
  let execution = await readRecord(scope, files);
  const fingerprints = new Set(
    request.secrets.filter(Boolean).map((secret) => digest(Buffer.from(secret))),
  );
  const rawDiagnostics = (execution.redaction_sha256 ?? []).every((hash) => fingerprints.has(hash));
  const ephemeral = new Set(
    (request.ephemeral_secrets ?? []).map((secret) => digest(Buffer.from(secret))),
  );
  if ([...ephemeral].some((hash) => !fingerprints.has(hash))) {
    throw invalid();
  }
  if (foreignExecution(scope, execution)) {
    throw invalid();
  }
  const matrix = execution.trials ?? enumerateTrials(identity.execution_id, execution.config);
  checkFrozenSelection(scope, matrix);
  if (scope.group) {
    execution = memberView(scope, execution, matrix);
    files.generated('execution.json', Buffer.from(canonicalJson(toJsonValue(execution)).bytes));
  }
  return { execution, rawDiagnostics, ephemeral };
};
