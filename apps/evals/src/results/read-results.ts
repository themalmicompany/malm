import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { evaluationRoot, readRunRecord } from '../storage/execution-storage.ts';
import { enoentErrorSchema, type ResultSelection } from './read-results.schema.ts';
import type { ResultRevisionSelection } from './selection/revision.schema.ts';
import { readExecutionResult } from './read-execution.ts';

/** A saved execution directory and the record it holds. */
type ExecutionRecord = Awaited<ReturnType<typeof readRunRecord>>;

const assertSelection = (selection: ResultSelection) => {
  if (
    selection.execution_id &&
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(selection.execution_id)
  ) {
    throw new Error(
      'Invalid execution ID. Use the exact saved execution_id from malm eval execute; it cannot contain path separators.',
    );
  }
};

const readDirectories = async (root: string, executionDirectory: string | undefined) => {
  if (executionDirectory) {
    return [];
  }
  return readdir(root, { withFileTypes: true }).catch((error) => {
    if (enoentErrorSchema.safeParse(error).success) {
      return [];
    }
    throw new Error(
      'Saved executions could not be listed. Check read permissions on the evaluation executions directory before retrying results.',
    );
  });
};

const executionNames = (
  entries: Awaited<ReturnType<typeof readDirectories>>,
  selection: ResultSelection,
  executionDirectory: string | undefined,
) =>
  executionDirectory && selection.execution_id
    ? [selection.execution_id]
    : entries
        .filter(
          (entry) =>
            entry.isDirectory() &&
            /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(entry.name) &&
            (!selection.execution_id || entry.name === selection.execution_id),
        )
        .map((entry) => entry.name);

const assertExecutions = (names: string[], evaluationId: string, selection: ResultSelection) => {
  if (!names.length) {
    throw new Error(
      selection.execution_id
        ? `Execution ${selection.execution_id} was not found for ${evaluationId}. Remove --run to inspect the latest execution.`
        : `No executions are saved for ${evaluationId}. Run malm eval execute --evaluation ${evaluationId} after preparing and authorizing the evaluation.`,
    );
  }
};

const readRecords = async (
  names: string[],
  root: string,
  executionDirectory: string | undefined,
): Promise<{ directory: string; execution: ExecutionRecord }[]> => {
  const records = await Promise.all(
    names.map(async (name) => {
      const directory = executionDirectory ?? join(root, name);
      return { directory, execution: await readRunRecord(directory) };
    }),
  );
  records.sort(
    (a, b) =>
      b.execution.created_at.localeCompare(a.execution.created_at) ||
      b.execution.execution_id.localeCompare(a.execution.execution_id),
  );
  return records;
};

const selectRecords = (
  records: { directory: string; execution: ExecutionRecord }[],
  selection: ResultSelection,
) => {
  const selected = selection.scenario
    ? records.filter(({ execution }) =>
        execution.config.scenarios.some((scenario) => scenario.id === selection.scenario),
      )
    : records.slice(0, 1);
  if (!selected.length) {
    throw new Error(
      `Scenario ${selection.scenario ?? ''} was not found in the selected saved executions. Use a scenario ID from the execution's original configuration.`,
    );
  }
  return selected;
};

type ReadResultsArguments = [
  evaluationId: string,
  selection?: ResultSelection,
  executionDirectory?: string,
  revisions?: ResultRevisionSelection,
];

const readResultsFor = async ([
  evaluationId,
  selection = {},
  executionDirectory,
  revisions,
]: ReadResultsArguments) => {
  if (revisions && (!executionDirectory || !selection.execution_id)) {
    throw new Error('Pinned results require one explicit execution directory and ID.');
  }
  assertSelection(selection);
  const root = join(evaluationRoot(evaluationId), 'executions');
  const entries = await readDirectories(root, executionDirectory);
  const names = executionNames(entries, selection, executionDirectory);
  assertExecutions(names, evaluationId, selection);
  const records = await readRecords(names, root, executionDirectory);
  const selected = selectRecords(records, selection);
  const executions = await Promise.all(
    selected.map(({ directory, execution }) =>
      readExecutionResult({
        directory,
        execution,
        evaluationId,
        selection,
        revisions,
      }),
    ),
  );
  return { evaluation_id: evaluationId, selection, executions };
};

/** Select saved executions only. Scenario history uses historical configuration, not today's scenarios. */
export const readResults = (...args: ReadResultsArguments) => readResultsFor(args);

export type { EvaluationResults } from './read-results.schema.ts';
