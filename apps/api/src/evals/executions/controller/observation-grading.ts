import { constants } from 'node:fs';
import { chmod, chown, link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Database } from '../../../database/connection.ts';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import {
  MTEST_OBSERVATION_DIRECTORY,
  automaticJudgmentStateSchema,
  gradeMtestObservation,
  inputPathSchema,
  mtestObservationEvidencePaths,
  trialForId,
  type EvalConfig,
  type LinearObservationReceipt,
} from '@malm/eval-contracts';
import { readTrialReleaseReceipt } from './capture/receipts.ts';
import { errorCode } from '@malm/os-compat';
import { controllerReleaseReceiptSchema } from './capture/capture.schema.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import {
  observationPlanFor,
  readSealedObservationPair,
  type Plan,
} from './observation-lifecycle.ts';
import { LinearObservationError } from './observation.ts';
import { controllerAttemptDirectory } from './runtime.ts';
import { optionalControllerFact } from './state.ts';

type ActionScope = {
  org_id: string;
  evaluation_id: string;
  execution_id: string;
  request_id: string;
  controller_id: string;
  action_revision: number;
};

type GradingWork = {
  config: EvalConfig;
  input_manifest: { sha256: string };
};

type AttemptReference = { judge_state?: { path: string; sha256: string } | undefined };

type CheckpointFile = { path: string; sha256: string; bytes: number };

/** The frozen plan fields the controller can derive before it reads the committed release. */
type ReleasePlan = Omit<Plan, 'artifact_sha256'>;

/** Everything the controller staged, or the fixed paths that must stay uncited. */
export type ControllerObservationExpectation =
  | { status: 'sealed'; files: [CheckpointFile, CheckpointFile] }
  | { status: 'incomplete'; paths: [string, string] | null };

const observationCopyPattern = new RegExp(
  `(?:^|/)${MTEST_OBSERVATION_DIRECTORY}/(?:before|after)\\.json$`,
  'u',
);

const readNoFollow = async (path: string) => {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error('Controller observation copy is not a regular file.');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
};

/**
 * Resolve the frozen observation plan for one saved trial. A scenario that does not
 * declare the check is inert; a declaring scenario without its allocated issue is a
 * frozen-config contradiction, not a missing verdict. The artifact binding is read from
 * the committed release afterwards, not from the current controller runtime.
 */
const observationGradingPlan = (input: {
  work: GradingWork;
  scope: ActionScope;
  trial: { trial_id: string; attempt: number };
}) => {
  const selected = trialForId(input.scope.execution_id, input.work.config, input.trial.trial_id);
  if (!selected) {
    throw new Error('Saved trial is outside its frozen matrix.');
  }
  const scenario = input.work.config.scenarios.find((entry) => entry.id === selected.scenario_id);
  if (!scenario?.requirements?.some((requirement) => requirement.kind === 'linear-observation')) {
    return null;
  }
  const planned = observationPlanFor(input.work.config, selected);
  if (!planned) {
    throw new Error('A declaring scenario has no frozen MTEST observation allocation.');
  }
  const plan: ReleasePlan = {
    issue_id: planned.issue_id,
    source_sha256: input.work.input_manifest.sha256,
    config_sha256: canonicalJson(toJsonValue(input.work.config)).hash,
  };
  return { plan, trial: selected };
};

/** The snapshot directory is named only by the sealed judge state; never guess it. */
const observationSnapshot = async (input: {
  target: string;
  attempt: AttemptReference;
  scope: ActionScope;
  trial: { trial_id: string };
}) => {
  const reference = input.attempt.judge_state;
  if (!reference) {
    return null;
  }
  const bytes = await readNoFollow(join(input.target, reference.path));
  if (sha256(bytes) !== reference.sha256) {
    throw new Error('Saved judge state changed before observation staging.');
  }
  const state = automaticJudgmentStateSchema.parse(parseJson(bytes.toString('utf8')));
  if (state.execution_id !== input.scope.execution_id || state.trial_id !== input.trial.trial_id) {
    throw new Error('Saved judge state belongs to another trial.');
  }
  const path = state.snapshot?.path;
  if (!path) {
    return null;
  }
  const parsed = inputPathSchema.safeParse(path);
  if (!parsed.success) {
    throw new Error('Saved observation snapshot path is unsafe.');
  }
  return parsed.data;
};

const ensureCopyDirectory = async (directory: string) => {
  await mkdir(directory, { mode: 0o750 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Controller observation directory is redirected.');
  }
  await chmod(directory, 0o750);
  if (process.getuid?.() === 0) {
    await chown(directory, 0, 2000);
  }
};

const syncDirectory = async (directory: string) => {
  const handle = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/**
 * Publish the canonical JSON of one sealed receipt. The copy is hash-equal to the receipt
 * the controller sealed, even though its bytes are the canonical re-encoding; an existing
 * different copy is a collision.
 */
const placeCopy = async (path: string, body: Uint8Array) => {
  const expected = sha256(body);
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return null;
  });
  if (existing) {
    if (
      !existing.isFile() ||
      existing.isSymbolicLink() ||
      (process.getuid?.() === 0 && existing.uid !== 0)
    ) {
      throw new Error('Controller observation copy is redirected or writable.');
    }
    const bytes = await readNoFollow(path);
    if (bytes.length !== body.length || sha256(bytes) !== expected) {
      throw new Error('Controller observation path is occupied by different bytes.');
    }
    return;
  }
  const temporary = join(dirname(path), '.observation-' + randomUUID() + '.pending');
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o440,
  );
  try {
    await handle.writeFile(body);
    await handle.chmod(0o440);
    if (process.getuid?.() === 0) {
      await handle.chown(0, 2000);
    }
    await handle.sync();
    try {
      await link(temporary, path);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        throw error;
      }
    }
  } finally {
    await handle.close();
    await unlink(temporary).catch(() => undefined);
  }
  await syncDirectory(dirname(path));
  const bytes = await readNoFollow(path);
  if (bytes.length !== body.length || sha256(bytes) !== expected) {
    throw new Error('Controller observation copy changed during placement.');
  }
};

const copyOf = (receipt: LinearObservationReceipt) => {
  const encoded = canonicalJson(toJsonValue(receipt));
  return { bytes: encoded.bytes, sha256: encoded.hash, size: encoded.bytes.length } as const;
};

/**
 * A retry may already hold the two copies in its verified baseline. Reusing them keeps
 * the earlier controller attestation and needs no second Linear read; the staged bytes
 * must still match the committed hashes.
 */
const reuseBaselineCopies = async (input: {
  baseline: { files: ReadonlyArray<CheckpointFile> } | null;
  paths: [string, string] | null;
  target: string;
}): Promise<ControllerObservationExpectation | null> => {
  if (!input.baseline || !input.paths) {
    return null;
  }
  const copied = input.paths.map((path) =>
    input.baseline?.files.find((file) => file.path === path),
  );
  const [before, after] = copied;
  if (!before || !after) {
    return null;
  }
  for (const file of [before, after]) {
    const bytes = await readNoFollow(join(input.target, file.path)).catch(() => null);
    if (!bytes || bytes.length !== file.bytes || sha256(bytes) !== file.sha256) {
      return null;
    }
  }
  return { status: 'sealed', files: [before, after] };
};

/**
 * Place the byte copies the sealed saved grader expects. The controller is the only writer
 * of `controller-observation/`, and it reuses the two receipts it sealed for the released
 * trial instead of reading Linear a second time.
 */
export const stageControllerObservation = async (input: {
  config: ExecutionControllerConfig;
  pool: Database;
  scope: ActionScope;
  work: GradingWork;
  trial: { trial_id: string; attempt: number };
  attempt: AttemptReference;
  target: string;
  baseline: { files: ReadonlyArray<CheckpointFile> } | null;
}): Promise<ControllerObservationExpectation | null> => {
  const trial = input.trial;
  const resolved = observationGradingPlan({
    work: input.work,
    scope: input.scope,
    trial,
  });
  if (!resolved) {
    return null;
  }
  const snapshot = await observationSnapshot({
    target: input.target,
    attempt: input.attempt,
    scope: input.scope,
    trial,
  });
  const paths = snapshot ? mtestObservationEvidencePaths(snapshot) : null;
  const fixed: [string, string] | null = paths ? [paths.before, paths.after] : null;
  const directory = controllerAttemptDirectory(input.config, {
    execution_id: input.scope.execution_id,
    trial_id: trial.trial_id,
    attempt: trial.attempt,
  });
  const released = await optionalControllerFact(
    join(directory, 'capture-released.json'),
    controllerReleaseReceiptSchema,
  );
  if (!released) {
    return (
      (await reuseBaselineCopies({
        baseline: input.baseline,
        paths: fixed,
        target: input.target,
      })) ?? { status: 'incomplete', paths: fixed }
    );
  }
  if (
    released.scope.org_id !== input.scope.org_id ||
    released.scope.execution_id !== input.scope.execution_id ||
    released.scope.trial_id !== trial.trial_id ||
    released.scope.attempt !== trial.attempt
  ) {
    throw new Error('Saved observation release belongs to another trial.');
  }
  const committed = await readTrialReleaseReceipt(input.pool, released.scope);
  if (!committed) {
    throw new Error('Saved observation has no committed release.');
  }
  // FOUND-71 sealed every receipt with the trial-time runtime, which the committed
  // capture records as `manifest.release_hash`. A controller deploy between the trial and
  // this grade changes the current runtime, never the sealed artifact.
  const artifact_sha256 = committed.capture.manifest?.release_hash;
  if (!artifact_sha256) {
    throw new Error('Saved observation has no committed release artifact.');
  }
  const plan: Plan = { ...resolved.plan, artifact_sha256 };
  let pair: Awaited<ReturnType<typeof readSealedObservationPair>>;
  try {
    pair = await readSealedObservationPair({
      directory,
      scope: released.scope,
      plan,
    });
  } catch (error) {
    // An unresolved marker or conflicting facts cannot produce a sealed pair. The saved
    // grader then keeps its frozen ungradable finding instead of failing the action;
    // absent copies are never rescued by a baseline reuse here.
    if (
      error instanceof LinearObservationError &&
      (error.code === 'LINEAR_OBSERVATION_UNRESOLVED' ||
        error.code === 'LINEAR_OBSERVATION_CONFLICT')
    ) {
      return { status: 'incomplete', paths: fixed };
    }
    throw error;
  }
  if (!pair || !snapshot || !paths) {
    return (
      (await reuseBaselineCopies({
        baseline: input.baseline,
        paths: fixed,
        target: input.target,
      })) ?? { status: 'incomplete', paths: fixed }
    );
  }
  const stop = committed.capture.stop_proof;
  if (
    !stop ||
    pair.after.capture_sha256 !== committed.capture.sha256 ||
    pair.after.capture_sha256 !== committed.proof.acknowledgement_sha256 ||
    pair.after.release_acknowledgement_sha256 !== committed.proof.acknowledgement_sha256 ||
    pair.after.stop_proof_sha256 !== canonicalJson(toJsonValue(stop)).hash ||
    pair.after.pod_identity_sha256 !== canonicalJson(toJsonValue(committed.proof.identity)).hash ||
    pair.after.stopped_at !== stop.observed_at ||
    pair.after.released_at !== committed.proof.observed_at
  ) {
    throw new Error('Saved observation is not bound to the committed release.');
  }
  const grade = gradeMtestObservation({
    issue_id: plan.issue_id,
    scope: {
      org_id: released.scope.org_id,
      execution_id: released.scope.execution_id,
      trial_id: released.scope.trial_id,
      attempt: released.scope.attempt,
    },
    before: pair.before,
    after: pair.after,
    binding: {
      source_sha256: plan.source_sha256,
      config_sha256: plan.config_sha256,
      artifact_sha256: plan.artifact_sha256,
    },
  });
  if (grade.status !== 'graded') {
    throw new Error(`Saved observation cannot be graded (${grade.reason}).`);
  }
  const before = copyOf(pair.before);
  const after = copyOf(pair.after);
  await ensureCopyDirectory(join(input.target, snapshot, MTEST_OBSERVATION_DIRECTORY));
  await placeCopy(join(input.target, paths.before), before.bytes);
  await placeCopy(join(input.target, paths.after), after.bytes);
  return {
    status: 'sealed',
    files: [
      { path: paths.before, sha256: before.sha256, bytes: before.size },
      { path: paths.after, sha256: after.sha256, bytes: after.size },
    ],
  };
};

/**
 * Before upload, reject a checkpoint that cites copies the controller did not seal. A
 * missing pair keeps the frozen ungradable finding and never becomes a pass.
 */
export const verifyControllerObservation = (
  expectation: ControllerObservationExpectation | null,
  files: ReadonlyArray<CheckpointFile>,
) => {
  if (!expectation) {
    return;
  }
  if (expectation.status === 'sealed') {
    for (const expected of expectation.files) {
      const file = files.find((entry) => entry.path === expected.path);
      if (!file || file.sha256 !== expected.sha256 || file.bytes !== expected.bytes) {
        throw new Error('Saved grading observation copy differs from its sealed receipt.');
      }
    }
    return;
  }
  const cited = expectation.paths
    ? files.some((entry) => expectation.paths?.includes(entry.path))
    : files.some((entry) => observationCopyPattern.test(entry.path));
  if (cited) {
    throw new Error('Saved grading cites an unsealed controller observation copy.');
  }
};
