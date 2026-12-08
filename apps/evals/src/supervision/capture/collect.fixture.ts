import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  enumerateTrials,
  runRecordSchema,
  trialRecordSchema,
  trialSelectionSchema,
} from '@malm/eval-contracts';
import { candidate, config } from '../../execution/rerun.fixture.ts';
import type { TrialCollection } from './capture.schema.ts';

export const orgId = '83000000-0000-4000-8000-000000000001';
export const evaluationId = '83000000-0000-4000-8000-000000000002';
export const executionId = '83000000-0000-4000-8000-000000000003';
export const requestId = '83000000-0000-4000-8000-000000000004';
export const controllerId = '83000000-0000-4000-8000-000000000005';
export const harborTrialId = '83000000-0000-4000-8000-000000000006';
const trials = enumerateTrials(executionId, config);
const firstOf = (scenario: string) => {
  const trial = trials.find((item) => item.scenario_id === scenario);
  if (!trial) {
    throw new Error(`The fixture config has no ${scenario}.`);
  }
  // The frozen matrix entry is a selection without its attempt; strip the record's other fields.
  return trialSelectionSchema.omit({ attempt: true }).strip().parse(trial);
};
/** The first repetition of scenarios 0, 1 and 2 for the first agent. */
export const first = firstOf('scenario-0');
export const second = firstOf('scenario-1');
export const third = firstOf('scenario-2');
export const trialId = first.trial_id;
export const otherTrialId = second.trial_id;
export const thirdTrialId = third.trial_id;
export const recordPath = `trials/${trialId}/attempts/1/trial.json`;
export const harbor = `trials/${trialId}/attempts/1/evidence/harbor/${trialId}__a1`;

export const frozen = { ...config, evaluation_id: evaluationId };
export const matrix = [first, second];
export const selection = (index: number) =>
  trialSelectionSchema.parse({ ...matrix[index], attempt: 1 });
export const selected = selection(0);

export const json = (value: Parameters<typeof toJsonValue>[0]) =>
  Buffer.from(canonicalJson(toJsonValue(value)).bytes);
export const hash = (value: Parameters<typeof toJsonValue>[0]) =>
  canonicalJson(toJsonValue(value)).hash;

export const runRecord = (overrides: Record<string, unknown> = {}) =>
  runRecordSchema.parse({
    schema_version: '0.2.0',
    execution_id: executionId,
    evaluation_id: evaluationId,
    status: 'failed',
    created_at: '2026-12-01T10:00:00.000Z',
    finished_at: '2026-12-01T10:05:00.000Z',
    config: frozen,
    grading_policy: 'independent-v1',
    candidate,
    trials: matrix,
    selected_trial_ids: [trialId],
    harbor_directory: '/harbor/run',
    ...overrides,
  });

export const trialRecord = (overrides: Record<string, unknown> = {}) =>
  trialRecordSchema.parse({
    ...matrix[0],
    execution_id: executionId,
    attempt: 1,
    status: 'failed',
    reason: 'The runtime recorded an execution exception.',
    ...overrides,
  });

export const scope = (trial = trialId) => ({
  org_id: orgId,
  execution_id: executionId,
  trial_id: trial,
  attempt: 1,
  request_id: requestId,
  controller_id: controllerId,
  controller_epoch: 1,
});

/** One controller attempt on disk, laid out where the collector expects it. */
export const attemptFixture = async (status: 'failed' | 'completed' | 'unknown' = 'failed') => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'malm-collect-')));
  const controllerDirectory = join(root, controllerId);
  const attempt = join(controllerDirectory, 'runs', executionId, trialId, '1');
  const directory = join(attempt, 'runtime', 'run');
  const spool = join(attempt, 'capture-runtime', 'checkpoint');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(dirname(spool), { mode: 0o700 });
  const write = async (path: string, body: Buffer | string, base = directory) => {
    await mkdir(dirname(join(base, path)), { recursive: true, mode: 0o700 });
    await writeFile(join(base, path), body);
  };
  const execution = runRecord(status === 'completed' ? { status } : {});
  await write('execution.json', json(execution));
  const collection: TrialCollection = {
    directory,
    controller_directory: controllerDirectory,
    spool_directory: spool,
    identity: {
      ...scope(),
      schema_version: 1,
      evaluation_id: evaluationId,
      action_revision: 1,
      sequence: 1,
      status,
      config_sha256: hash(execution.config),
      input_sha256: 'c'.repeat(64),
      preparation_sha256: hash(execution.candidate),
      release_hash: 'd'.repeat(64),
      protocol: 'trial_capture_v1',
      owner_epoch: 1,
    },
    selected_trials: [selected],
    secrets: [],
  };
  return { root, controllerDirectory, directory, spool, write, collection, execution };
};

/** Every published spool file, relative to the spool, with its bytes. */
export const spoolContents = async (spool: string) => {
  const contents: Record<string, string> = {};
  for (const entry of await readdir(spool, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      contents[path.slice(spool.length + 1)] = (await readFile(path)).toString('utf8');
    }
  }
  return contents;
};

/** Sealed spools are read-only; reopen them so the temporary root can be removed. */
export const removeFixture = async (root: string) => {
  const open = async (path: string): Promise<void> => {
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        await open(join(path, entry.name));
      }
    }
  };
  await open(root);
  await rm(root, { recursive: true, force: true });
};
