import {
  agentAuthMethod,
  type EvalRunRecord as ExecutionRecord,
  type ExecutionPlan,
  type TrialRecord,
} from '@malm/eval-contracts';
import { getExecutionTrials } from '../execution/enumerate-trials.ts';
import { inspectRunOwner as inspectExecutionOwner } from '../storage/execution-lock.ts';
import { summarizeScenarioResults } from '../grading/shared/summarize-scenario-results.ts';
import { readResultTrials } from './selection/read.ts';
import type { ResultRevisionSelection } from './selection/revision.schema.ts';
import type { ResultSelection } from './read-results.schema.ts';
import { readAnalysisView } from './analysis/storage.ts';
import { buildAnalysisTakeaway } from './analysis/input/facts.ts';
import {
  readHtmlReportStatus,
  reportSourceSignature,
  reportHash,
} from './html/state/report-state.ts';
import { readTrialResult, type TrialContext, type TrialResult } from './read-trial.ts';

/** Coarse report taxonomy: both MCP transports render as MCP. */
const reportInterface = (
  kind: 'cli' | 'mcp-stdio' | 'mcp-http' | 'plugin',
): 'cli' | 'mcp' | 'plugin' => (kind === 'mcp-stdio' || kind === 'mcp-http' ? 'mcp' : kind);

/** Saved records before per-agent plans existed carry the one plan their interruption check used. */
const executionPlans = (execution: ExecutionRecord): readonly ExecutionPlan[] =>
  execution.plans ??
  (execution.auth_method && execution.auth_method !== 'api-key' ? [execution.auth_method] : []);

export type ExecutionSource = {
  directory: string;
  execution: ExecutionRecord;
  evaluationId: string;
  selection: ResultSelection;
  revisions: ResultRevisionSelection | undefined;
};

const assertExecutionScope = ({ execution, evaluationId, selection }: ExecutionSource) => {
  if (
    execution.evaluation_id !== evaluationId ||
    (selection.execution_id && execution.execution_id !== selection.execution_id)
  ) {
    throw new Error(
      'A saved execution belongs to another evaluation. Preserve the records and correct the storage association before reading results.',
    );
  }
};

const assertSavedTrials = (savedTrials: TrialRecord[], expectedTrials: TrialRecord[]) => {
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
};

const trialRecords = (execution: ExecutionRecord, savedTrials: TrialRecord[]) => {
  const expectedTrials = getExecutionTrials(execution);
  assertSavedTrials(savedTrials, expectedTrials);
  return expectedTrials.map(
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
};

const assertTrialIdentities = (records: TrialRecord[], expected: TrialRecord[]) => {
  for (const [index, trial] of records.entries()) {
    const scheduled = expected[index];
    if (
      !scheduled ||
      trial.scenario_id !== scheduled.scenario_id ||
      trial.coding_agent_index !== scheduled.coding_agent_index ||
      trial.repetition !== scheduled.repetition
    ) {
      throw new Error(
        'A trial identity does not match the scheduled scenario, agent and repetition. Restore the original trial record before reading results.',
      );
    }
  }
};

const trialContext = (
  source: ExecutionSource,
  trial: TrialRecord,
  context: {
    savedTrials: TrialRecord[];
    owner: Awaited<ReturnType<typeof inspectExecutionOwner>>;
    sourceHashes: Map<string, string>;
    documentHashes: Map<string, string>;
  },
): TrialContext => {
  const { directory, execution, revisions } = source;
  const scenario = execution.config.scenarios.find((entry) => entry.id === trial.scenario_id);
  const agent = execution.config.agents[trial.coding_agent_index];
  if (trial.execution_id !== execution.execution_id || !scenario || !agent) {
    throw new Error(
      'A trial does not match its saved execution configuration. Restore the original records; do not omit the trial from scoring.',
    );
  }
  return {
    directory,
    execution,
    scenario,
    agent,
    trial,
    savedTrials: context.savedTrials,
    owner: context.owner,
    plans: executionPlans(execution),
    revisions,
    sourceHashes: context.sourceHashes,
    documentHashes: context.documentHashes,
  };
};

const executionFields = async (
  source: ExecutionSource,
  allTrials: TrialResult[],
  maps: { sourceHashes: Map<string, string>; documentHashes: Map<string, string> },
): Promise<{
  analysis_source_sha256?: string;
  analysis_documents_sha256?: Record<string, string>;
  takeaway?: ReturnType<typeof buildAnalysisTakeaway>;
  analysis?: Awaited<ReturnType<typeof readAnalysisView>>;
}> => {
  const { directory, execution } = source;
  const analysisSource = reportHash(
    JSON.stringify({
      record: execution,
      trials: [...maps.sourceHashes].sort(([a], [b]) => a.localeCompare(b)),
    }),
  );
  const analysis = await readAnalysisView(directory, analysisSource);
  return {
    analysis_source_sha256: analysisSource,
    analysis_documents_sha256: Object.fromEntries(maps.documentHashes),
    takeaway: buildAnalysisTakeaway(
      allTrials.map((entry) => ({ ...entry.trial, result: entry.result })),
    ),
    analysis,
  };
};

const selectedTrials = (selection: ResultSelection, trials: TrialResult[]) => {
  const filtered = trials.filter(
    (entry) =>
      (!selection.scenario || entry.trial.scenario_id === selection.scenario) &&
      (!selection.trial || entry.trial.trial_id === selection.trial),
  );
  if (selection.trial && !filtered.length) {
    throw new Error('Selected trial was not found in the execution.');
  }
  return filtered;
};

const executionResult = async (
  source: ExecutionSource,
  allTrials: TrialResult[],
  maps: { sourceHashes: Map<string, string>; documentHashes: Map<string, string> },
) => {
  const { directory, execution, selection } = source;
  const analysisFields = await executionFields(source, allTrials, maps);
  const report = await readHtmlReportStatus(
    directory,
    reportSourceSignature(execution.status, allTrials, analysisFields.analysis),
  );
  const trials = selectedTrials(selection, allTrials);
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
      auth_method: agentAuthMethod(agent, executionPlans(execution)),
      summary: summarizeScenarioResults(
        summaryInputs.filter(
          (_, trialIndex) => trials[trialIndex]?.trial.coding_agent_index === index,
        ),
      ),
    })),
    trials,
  };
};

/** Read one saved execution's trials, grades and report fields. */
export const readExecutionResult = async (source: ExecutionSource) => {
  assertExecutionScope(source);
  const { directory, execution, revisions } = source;
  const savedTrials = await readResultTrials(directory, execution, revisions);
  const owner = await inspectExecutionOwner(directory);
  const expected = getExecutionTrials(execution);
  const records = trialRecords(execution, savedTrials);
  assertTrialIdentities(records, expected);
  const sourceHashes = new Map<string, string>();
  const documentHashes = new Map<string, string>();
  const allTrials = await Promise.all(
    records.map((trial) =>
      readTrialResult(
        trialContext(source, trial, { savedTrials, owner, sourceHashes, documentHashes }),
      ),
    ),
  );
  return executionResult(source, allTrials, { sourceHashes, documentHashes });
};
