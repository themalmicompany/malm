import { summarizeScenarioResults } from '../../../grading/shared/summarize-scenario-results.ts';
import { scenarioResultLabel } from '../../../grading/shared/scenario-result.ts';
import { icon } from '../icons.ts';
const resultIcons = {
  passed: 'Check',
  failed: 'X',
  ungradable: 'Question',
  error: 'WarningCircle',
  not_graded: 'Info',
} as const;
import {
  escapeHtml as html,
  interfaceCallCount,
  median,
  type ReportExecution,
  type ReportTrial,
} from '../state/html-format.ts';

const cellSummary = (trials: ReportTrial[]) =>
  summarizeScenarioResults(
    trials.map(({ trial, result }) => ({
      execution_id: trial.execution_id,
      trial_id: trial.trial_id,
      result,
    })),
  );

const hasIssue = (entry: ReportTrial): boolean =>
  entry.trial.status !== 'completed' ||
  entry.record_status !== 'available' ||
  entry.grade_status !== 'available' ||
  ['ungradable', 'error', 'not_graded'].includes(entry.result);

const scenarioName = (id: string): string => {
  const words = id.replaceAll(/[-_]+/gu, ' ');
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

export const renderAttemptMenu = (trials: ReportTrial[], id: string, groupId?: string): string =>
  `<div popover class="attempt-menu" id="${html(id)}" aria-label="Choose trial">${trials
    .map(
      ({ trial, result }) =>
        `<button type="button" ${groupId ? `data-detail="${html(groupId)}" data-open-attempt` : 'data-select-attempt'}="${html(trial.trial_id)}"><span>Trial ${html(trial.repetition)}</span><span class="${result === 'passed' ? 'pass' : result === 'failed' ? 'fail' : 'issue'}">${html(scenarioResultLabel[result])}</span></button>`,
    )
    .join('')}</div>`;

export const renderScenarioTable = (execution: ReportExecution) => {
  const scenarios = [
    ...new Map(execution.trials.map((entry) => [entry.scenario.id, entry.scenario])).values(),
  ];
  const groups: Array<{ id: string; title: string; trials: ReportTrial[] }> = [];
  const rows = scenarios
    .map((scenario, scenarioIndex) => {
      const all = execution.trials.filter((entry) => entry.scenario.id === scenario.id);
      const total = cellSummary(all);
      const issues = all.some(hasIssue);
      const filters = [
        total.failed > 0 ? 'failed' : '',
        issues ? 'execution' : '',
        !issues && total.total > 0 && total.passed === total.total ? 'passed' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const cells = execution.agents
        .map((agent, index) => {
          const trials = all.filter((entry) => entry.trial.coding_agent_index === index);
          const summary = cellSummary(trials);
          const resultLabel =
            trials.length === 1 && trials[0]
              ? scenarioResultLabel[trials[0].result]
              : [
                  summary.passed ? `${String(summary.passed)} passed` : '',
                  summary.failed ? `${String(summary.failed)} failed` : '',
                  summary.ungradable ? `${String(summary.ungradable)} ungradable` : '',
                  summary.errors ? `${String(summary.errors)} errors` : '',
                  summary.not_graded ? `${String(summary.not_graded)} not graded` : '',
                ]
                  .filter(Boolean)
                  .join(', ') || 'Not graded';
          const id = `case-${String(scenarioIndex)}-${String(index)}`;
          const title = `${scenario.id} — ${agent.kind} / ${agent.model}`;
          groups.push({ id, title, trials });
          const time = median(
            trials.flatMap(({ evidence }) => {
              const task = 'steps' in evidence.harbor ? evidence.harbor.steps.task : null;
              return task && !task.failure && task.duration_seconds !== null
                ? [task.duration_seconds]
                : [];
            }),
          );
          // A partial call trace is a lower bound. Keep it in trial details only.
          const calls = trials.map((entry) => {
            const count = interfaceCallCount(entry);
            return count?.coverage === 'complete' ? count.confirmed_calls : null;
          });
          const callMedian =
            calls.length && calls.every((value) => value !== null) ? median(calls) : null;
          const style =
            summary.failed && !summary.passed && summary.failed === trials.length
              ? 'fail'
              : summary.failed || trials.some(hasIssue)
                ? 'issue'
                : summary.graded === 0
                  ? 'incomplete'
                  : 'pass';
          const label = `${title}. ${resultLabel}; ${String(trials.length)} scheduled repetitions. Open for statuses and evidence.`;
          const single = trials.length === 1 ? trials[0] : undefined;
          const resultIcon = single
            ? icon(resultIcons[single.result]) +
              (single.result === 'passed' && hasIssue(single) ? icon('WarningCircle') : '')
            : summary.pass_rate === null
              ? 'No graded trials'
              : `${String(Math.round(summary.pass_rate))}%<small>${String(summary.passed)}/${String(summary.graded)} passed</small>`;
          const multiple = trials.length > 1;
          return `<td><button class="scenario-result ${style}" data-detail="${id}" ${multiple ? `popovertarget="${id}-attempts"` : ''} title="${html(label)}" aria-label="${html(label)}" data-result="${html(resultLabel)}" data-calls="${html(callMedian ?? 'Unavailable')}" data-time="${time === null ? 'Unavailable' : `${time.toFixed(1)} s`}"><span class="result-value">${resultIcon}</span><span class="result-action">${multiple ? icon('CaretDown') : 'View details'}</span></button>${multiple ? renderAttemptMenu(trials, `${id}-attempts`, id) : ''}</td>`;
        })
        .join('');
      return `<tr class="scenario-row" data-search="${html(`${scenario.id} ${scenario.prompt}`.toLowerCase())}" data-filters="${filters}"><td title="${html(scenario.prompt)}"><span class="case-name">${html(scenarioName(scenario.id))}</span></td>${cells}</tr>`;
    })
    .join('');
  return { rows, groups };
};
