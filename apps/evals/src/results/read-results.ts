import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionTrials } from '../execution/enumerate-trials.ts';
import { evaluationRoot, readRunRecord } from '../storage/execution-storage.ts';
import { readResultTrials, readResultGrades } from './selection/read.ts';
import type { ResultRevisionSelection } from './selection/revision.schema.ts';
import { scenarioResult } from '../grading/shared/scenario-result.ts';
import { summarizeScenarioResults } from '../grading/shared/summarize-scenario-results.ts';
import { readTrialEvidence } from '../evidence/read-evidence.ts';
import { summarizeEvidence } from './summarize-evidence.ts';
import {
  readHtmlReportStatus,
  reportSourceSignature,
  reportHash,
} from './html/state/report-state.ts';
import { enoentErrorSchema, type ResultSelection } from './read-results.schema.ts';
import { readTrialInterruption } from './interruption/index.ts';
import { validateIndependentGrade } from '../grading/independent/validate-grade.ts';
import { readReviewProgress } from '../storage/review/read-review-progress.ts';
import { inspectRunOwner } from '../storage/execution-lock.ts';
import { readAnalysisView } from './analysis/storage.ts';
import { buildAnalysisTakeaway } from './analysis/input/facts.ts';
import { readAnalysisDocuments } from './analysis/input/documents.ts';
import type { EvaluationAnalysis, EvaluationTakeaway } from '@malm/eval-contracts';

/** Coarse report taxonomy: both MCP transports render as MCP. */
const reportInterface = (
  kind: 'cli' | 'mcp-stdio' | 'mcp-http' | 'plugin',
): 'cli' | 'mcp' | 'plugin' => (kind === 'mcp-stdio' || kind === 'mcp-http' ? 'mcp' : kind);
export type { ResultSelection } from './read-results.schema.ts';

// Evidence summaries expose recorded facts without embedding raw histories.

/** Select saved executions only. Scenario history uses historical configuration, not today's scenarios. */
export const readResults = async (
  evaluationId: string,
  selection: ResultSelection = {},
  executionDirectory?: string,
  revisions?: ResultRevisionSelection,
) => {
  if (revisions && (!executionDirectory || !selection.execution_id)) {
    throw new Error('Pinned results require one explicit execution directory and ID.');
  }
  const root = join(evaluationRoot(evaluationId), 'executions');
  if (
    selection.execution_id &&
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(selection.execution_id)
  ) {
    throw new Error(
      'Invalid execution ID. Use the exact saved execution_id from malm eval execute; it cannot contain path separators.',
    );
  }
  const entries = executionDirectory
    ? []
    : await readdir(root, { withFileTypes: true }).catch((error) => {
        if (enoentErrorSchema.safeParse(error).success) {
          return [];
        }
        throw new Error(
          'Saved executions could not be listed. Check read permissions on the evaluation executions directory before retrying results.',
        );
      });
  const names =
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
  if (!names.length) {
    throw new Error(
      selection.execution_id
        ? `Execution ${selection.execution_id} was not found for ${evaluationId}. Remove --run to inspect the latest execution.`
        : `No executions are saved for ${evaluationId}. Run malm eval execute --evaluation ${evaluationId} after preparing and authorizing the evaluation.`,
    );
  }
  const records = await Promise.all(
    names.map(async (name) => ({
      directory: executionDirectory ?? join(root, name),
      execution: await readRunRecord(executionDirectory ?? join(root, name)),
    })),
  );
  records.sort(
    (a, b) =>
      b.execution.created_at.localeCompare(a.execution.created_at) ||
      b.execution.execution_id.localeCompare(a.execution.execution_id),
  );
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
  const executions = await Promise.all(
    selected.map(async ({ directory, execution }) => {
      if (
        execution.evaluation_id !== evaluationId ||
        (selection.execution_id && execution.execution_id !== selection.execution_id)
      ) {
        throw new Error(
          'A saved execution belongs to another evaluation. Preserve the records and correct the storage association before reading results.',
        );
      }
      const savedTrials = await readResultTrials(directory, execution, revisions);
      const authMethod = execution.auth_method ?? 'api-key';
      const owner = await inspectRunOwner(directory);
      const expectedTrials = getExecutionTrials(execution);
      if (
        new Set(savedTrials.map((trial) => trial.trial_id)).size !== savedTrials.length ||
        savedTrials.some(
          (trial) => !expectedTrials.some((expected) => expected.trial_id === trial.trial_id),
        )
      ) {
        throw new Error(
          'The execution has duplicate or unexpected trial records. Restore the saved trial records before summarizing trials.',
        );
      }
      const records = expectedTrials.map(
        (expected) =>
          savedTrials.find((trial) => trial.trial_id === expected.trial_id) ??
          (execution.selected_trial_ids && !execution.selected_trial_ids.includes(expected.trial_id)
            ? {
                ...expected,
                status: 'not_started' as const,
                reason: 'Trial was not selected for this execution request.',
              }
            : expected),
      );
      for (const [index, trial] of records.entries()) {
        const expected = expectedTrials[index];
        if (
          !expected ||
          trial.scenario_id !== expected.scenario_id ||
          trial.coding_agent_index !== expected.coding_agent_index ||
          trial.repetition !== expected.repetition
        ) {
          throw new Error(
            'A trial identity does not match the scheduled scenario, agent and repetition. Restore the original trial record before reading results.',
          );
        }
      }
      const sourceHashes = new Map<string, string>();
      const documentHashes = new Map<string, string>();
      const allTrials = await Promise.all(
        records.map(async (trial) => {
          const scenario = execution.config.scenarios.find(
            (entry) => entry.id === trial.scenario_id,
          );
          const agent = execution.config.agents[trial.coding_agent_index];
          if (trial.execution_id !== execution.execution_id || !scenario || !agent) {
            throw new Error(
              'A trial does not match its saved execution configuration. Restore the original records; do not omit the trial from scoring.',
            );
          }
          const [grades, evidence, reviewing] = await Promise.all([
            readResultGrades(directory, execution, trial, revisions),
            readTrialEvidence(directory, trial),
            readReviewProgress(
              directory,
              execution,
              trial,
              owner,
              revisions?.find((entry) => entry.trial_id === trial.trial_id)?.judge_state,
            ),
          ]);
          const selectedGrade = grades.latest?.data ?? null;
          const grade =
            selectedGrade &&
            (await validateIndependentGrade(directory, selectedGrade, trial, scenario))
              ? selectedGrade
              : null;
          if (selectedGrade && !grade) {
            reviewing.summary.status = 'error';
            reviewing.summary.message =
              'The selected grade has an invalid evidence or review revision. No accepted grade was projected.';
          }
          if (
            grade &&
            (grade.execution_id !== execution.execution_id || grade.trial_id !== trial.trial_id)
          ) {
            throw new Error(
              'A saved grade belongs to another trial. Restore the correct grade association before reading scenario results.',
            );
          }
          if (
            grade &&
            (!isDeepStrictEqual(grade.checks.requirements, scenario.requirements) ||
              !isDeepStrictEqual(
                grade.reviews.map((review) => ({
                  id: review.expectation_id,
                  text: review.expectation,
                })),
                scenario.expectations ?? [],
              ))
          ) {
            throw new Error(
              'Grade requirements differ from the saved scenario. Regrade using the original execution configuration before reading its result.',
            );
          }
          const checks = grade?.checks ?? {
            requirements: scenario.requirements ?? [],
            findings: [],
          };
          const taskOutcome = grade?.basis?.task_outcome ?? trial.status;
          const interruption = await readTrialInterruption(directory, trial, authMethod);
          const documents =
            execution.status === 'running'
              ? null
              : await readAnalysisDocuments(directory, trial, Boolean(scenario.preparation));
          if (documents) {
            documentHashes.set(trial.trial_id, documents.sha256);
          }
          sourceHashes.set(
            trial.trial_id,
            reportHash(
              JSON.stringify({
                trial,
                grade,
                evidence,
                documents: documents?.sha256 ?? null,
              }),
            ),
          );
          return {
            trial,
            record_status: savedTrials.some((saved) => saved.trial_id === trial.trial_id)
              ? 'available'
              : execution.status === 'running'
                ? 'pending'
                : 'unavailable',
            coding_agent: agent,
            auth_method: authMethod,
            scenario,
            grading_policy: execution.grading_policy,
            judging: reviewing.summary,
            grade,
            grades: grades.revisions.map((source) =>
              source.status === 'available'
                ? {
                    status: source.status,
                    path: source.path,
                    grade_id: source.data.grade_id,
                    created_at: source.data.created_at,
                  }
                : source,
            ),
            interruption,
            result:
              taskOutcome === 'failed'
                ? ('error' as const)
                : taskOutcome !== 'completed'
                  ? ('not_graded' as const)
                  : scenarioResult(checks, grade?.reviews),
            grade_status: grade
              ? 'available'
              : execution.status === 'running'
                ? 'pending'
                : 'unavailable',
            evidence: summarizeEvidence(evidence),
          };
        }),
      );
      const analysisSource = reportHash(
        JSON.stringify({
          record: execution,
          trials: [...sourceHashes].sort(([a], [b]) => a.localeCompare(b)),
        }),
      );
      const analysisFields: {
        analysis_source_sha256?: string;
        analysis_documents_sha256?: Record<string, string>;
        takeaway?: EvaluationTakeaway;
        analysis?: EvaluationAnalysis;
      } = {
        analysis_source_sha256: analysisSource,
        analysis_documents_sha256: Object.fromEntries(documentHashes),
        takeaway: buildAnalysisTakeaway(
          allTrials.map((entry) => ({ ...entry.trial, result: entry.result })),
        ),
        analysis: await readAnalysisView(directory, analysisSource),
      };
      const report = await readHtmlReportStatus(
        directory,
        reportSourceSignature(execution.status, allTrials, analysisFields.analysis),
      );
      const trials = allTrials.filter(
        (entry) =>
          (!selection.scenario || entry.trial.scenario_id === selection.scenario) &&
          (!selection.trial || entry.trial.trial_id === selection.trial),
      );
      if (selection.trial && !trials.length) {
        throw new Error('Selected trial was not found in the execution.');
      }
      const summaryInputs = trials.map(({ trial, result }) => ({
        execution_id: execution.execution_id,
        trial_id: trial.trial_id,
        result,
      }));
      return {
        ...analysisFields,
        directory,
        execution_id: execution.execution_id,
        name: execution.config.name,
        company: execution.config.company,
        status: execution.status,
        created_at: execution.created_at,
        finished_at: execution.finished_at ?? null,
        failure: execution.failure ?? null,
        finalization_errors: execution.finalization_errors ?? [],
        grading_errors: execution.grading_errors ?? [],
        report,
        interface: reportInterface(execution.config.interface.kind),
        candidate: {
          kind: execution.candidate.kind,
          ...execution.candidate.identity,
          ...(execution.candidate.kind === 'plugin'
            ? { format: execution.candidate.format, components: execution.candidate.inspection }
            : {}),
        },
        runtime: execution.candidate.runtime,
        summary: summarizeScenarioResults(summaryInputs),
        agents: execution.config.agents.map((agent, index) => ({
          ...agent,
          auth_method: authMethod,
          summary: summarizeScenarioResults(
            summaryInputs.filter(
              (_, trialIndex) => trials[trialIndex]?.trial.coding_agent_index === index,
            ),
          ),
        })),
        trials,
      };
    }),
  );
  return { evaluation_id: evaluationId, selection, executions };
};

export type { EvaluationResults } from './read-results.schema.ts';
