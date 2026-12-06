import {
  type EvalAuthMethod,
  type EvalConfig,
  type PreparedEvalCandidate,
  runRecordSchema,
  type EvalRunRecord,
  type ReviewerConfiguration,
  type TrialRecord,
} from '@malm/eval-contracts';
import { v4 as randomUUID } from 'uuid';
import { constants } from 'node:fs';
import { mkdir, readFile, readdir, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseJson } from '@malm/contracts';

import { describeExecutionError, evalErrors, EvaluationError } from '../execution/errors.ts';
import type { z } from 'zod';
import { preallocatedDirectorySchema, type DirectoryCreation } from './execution-storage.schema.ts';
import { atomicFile, durableDirectory, syncDirectory } from './io/atomic-file.ts';
export type { EvalRunRecord } from '@malm/eval-contracts';

export const evaluationRoot = (evaluationId: string): string => {
  if (
    !evaluationId ||
    evaluationId === '.' ||
    evaluationId === '..' ||
    /[/\\\0]/u.test(evaluationId)
  ) {
    throw new Error(
      'Evaluation ID must be one folder name without slashes or control characters. Correct evaluation_id in eval.json before accessing evaluation storage.',
    );
  }
  return join(process.env['MALM_HOME'] ?? join(homedir(), '.malm'), 'evaluations', evaluationId);
};

export const saveRunRecord = async (path: string, value: EvalRunRecord): Promise<void> => {
  const parsed = runRecordSchema.parse(value);
  const previous = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (previous) {
    const saved = runRecordSchema.parse(parseJson(previous));
    if (saved.redaction_sha256?.some((hash) => !parsed.redaction_sha256?.includes(hash))) {
      throw new Error('Execution redaction fingerprints cannot be removed.');
    }
    const immutable = [
      'execution_id',
      'evaluation_id',
      'config',
      'candidate',
      'trials',
      'selected_trial_ids',
      'reviewer_config',
      'grading_policy',
      'created_at',
    ] as const;
    if (immutable.some((key) => !isDeepStrictEqual(saved[key], parsed[key]))) {
      throw new Error(
        'Execution inputs are immutable. Start a new execution for a different configuration, candidate or trial matrix.',
      );
    }
  }
  await atomicFile(path, `${JSON.stringify(parsed, null, 2)}\n`, true);
};

export const createEvalRun = async (input: {
  config: EvalConfig;
  candidate: PreparedEvalCandidate;
  authMethod?: EvalAuthMethod;
  trials?: EvalRunRecord['trials'];
  reviewerConfig?: ReviewerConfiguration;
  assignment?: {
    execution_id: string;
    directory: string;
    attempts: TrialRecord[];
    preallocated_directory?: z.input<typeof preallocatedDirectorySchema>;
  };
}): Promise<{ directory: string; record: EvalRunRecord }> => {
  const executionId = runRecordSchema.shape.execution_id.parse(
    input.assignment?.execution_id ??
      `eval-${new Date().toISOString().replace(/[:.]/gu, '').replace('Z', '')}-${randomUUID().slice(0, 8)}`,
  );
  const directory =
    input.assignment?.directory ??
    join(evaluationRoot(input.config.evaluation_id), 'executions', executionId);
  if (!isAbsolute(directory)) {
    throw new Error('Execution workspace must be an absolute path.');
  }
  await durableDirectory(dirname(directory));
  if (input.assignment?.preallocated_directory) {
    const identity = preallocatedDirectorySchema.parse(input.assignment.preallocated_directory);
    const folder = await open(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      const actual = await folder.stat({ bigint: true });
      if (
        !actual.isDirectory() ||
        actual.dev !== identity.dev ||
        actual.ino !== identity.ino ||
        actual.uid !== BigInt(process.getuid?.() ?? -1) ||
        (actual.mode & 0o077n) !== 0n ||
        (await realpath(directory)) !== directory ||
        (await readdir(directory)).length
      ) {
        throw new Error(
          'Preallocated execution directory must be the verified private empty filesystem.',
        );
      }
      // An exclusive child claims this empty filesystem before any execution record is written.
      await mkdir(join(directory, 'execution'), { mode: 0o700 });
      await folder.sync();
    } finally {
      await folder.close();
    }
  } else {
    await mkdir(directory, { mode: 0o700 });
  }
  await syncDirectory(dirname(directory));
  // Execution inputs stay separate from evidence written directly by Harbor and Docker.
  const harborDirectory = join(directory, 'evidence', 'harbor');
  const createDirectory = (path: string): Promise<DirectoryCreation> =>
    durableDirectory(path).then(
      () => ({ status: 'fulfilled' }),
      (reason: Error) => ({ status: 'rejected', reason }),
    );
  const creation = await Promise.all([
    createDirectory(harborDirectory),
    createDirectory(join(directory, 'execution')),
  ]);
  const creationFailure = creation.find((result) => result.status === 'rejected');
  if (creationFailure?.status === 'rejected') {
    throw new EvaluationError(
      describeExecutionError(
        creationFailure.reason,
        evalErrors.runDirectoryCreationFailed(executionId, directory),
      ),
    );
  }
  const record = runRecordSchema.parse({
    execution_id: executionId,
    evaluation_id: input.config.evaluation_id,
    status: 'running',
    created_at: new Date().toISOString(),
    config: input.config,
    grading_policy: 'independent-v1',
    ...(input.authMethod ? { auth_method: input.authMethod } : {}),
    ...(input.assignment
      ? { selected_trial_ids: input.assignment.attempts.map((trial) => trial.trial_id) }
      : {}),
    ...(input.reviewerConfig ? { reviewer_config: input.reviewerConfig } : {}),
    candidate: input.candidate,
    ...(input.trials ? { trials: input.trials } : {}),
    harbor_directory: harborDirectory,
  });
  try {
    await saveRunRecord(join(directory, 'execution.json'), record);
  } catch (error) {
    const fallback = evalErrors.runRecordCreationFailed(executionId, directory);
    throw new EvaluationError(
      error instanceof Error ? describeExecutionError(error, fallback) : fallback,
    );
  }
  return { directory, record };
};

export const readRunRecord = async (directory: string): Promise<EvalRunRecord> => {
  const path = join(directory, 'execution.json');
  const source = await readFile(path, 'utf8');
  try {
    return runRecordSchema.parse(parseJson(source));
  } catch {
    throw new Error(
      `Execution record ${path} is invalid JSON or does not match the current execution schema. Preserve the file for diagnosis; do not overwrite historical results by rerunning setup.`,
    );
  }
};

export const finishEvalRun = async (
  directory: string,
  record: EvalRunRecord,
  result: Pick<EvalRunRecord, 'status' | 'failure'>,
): Promise<EvalRunRecord> => {
  const completed: EvalRunRecord = {
    ...record,
    ...result,
    finished_at: new Date().toISOString(),
  };
  await saveRunRecord(join(directory, 'execution.json'), completed);
  return completed;
};

/** Locate one retained run without requiring its original workspace. */
export const findEvalRun = async (executionId: string) => {
  if (!runRecordSchema.shape.execution_id.safeParse(executionId).success) {
    throw new Error('Use an exact saved execution ID.');
  }
  const root = join(process.env['MALM_HOME'] ?? join(homedir(), '.malm'), 'evaluations');
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    },
  );
  const matches = [];
  for (const entry of entries.filter((entry) => entry.isDirectory())) {
    const directory = join(root, entry.name, 'executions', executionId);
    const record = await readRunRecord(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (record) {
      if (record.execution_id !== executionId || record.evaluation_id !== entry.name) {
        throw new Error('Saved execution identity does not match its storage location.');
      }
      matches.push({ directory, record });
    }
  }
  const match = matches[0];
  if (matches.length !== 1 || !match) {
    throw new Error(
      matches.length
        ? 'Execution ID matches multiple evaluations.'
        : `Execution ${executionId} was not found.`,
    );
  }
  return match;
};
