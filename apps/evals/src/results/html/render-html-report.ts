import { readFile } from 'node:fs/promises';
import type { EvaluationResults } from '../read-results.ts';
import { escapeHtml as html } from './state/html-format.ts';
import { icon } from './icons.ts';
import { renderTrace } from './trace/render-trace.ts';
import { renderScenarioTable } from './components/render-scenario-table.ts';
import { renderTrialDetails } from './components/render-trial-details.ts';
import type { RetainedTaskUsage } from './components/render-trial-summary.ts';
import { renderAnalysis } from './components/render-analysis.ts';
import { evaluationRuntimeFile, evaluationRuntimeProgram } from '../../runtime-file.ts';
import type { EvaluationTraceArtifact } from '@malm/eval-contracts';
import { renderPublicTrace } from './trace/render-public-trace.ts';

const assetPath = (name: string): string => evaluationRuntimeFile(`results/html/${name}`);

const names = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };
const logos = { codex: 'codex', claude: 'claude', opencode: 'opencode' };

/** Populate the original report design from saved facts only. No grading or live calls. */
export const renderHtmlReport = async (
  results: EvaluationResults,
  generatedAt: string,
  options: {
    pdfAvailable?: boolean;
    secrets?: string[];
    retainedTraces?: EvaluationTraceArtifact[];
    retainedUsage?: ReadonlyMap<string, RetainedTaskUsage>;
  } = {},
): Promise<string> => {
  if (results.executions.length !== 1 || results.selection.scenario || results.selection.trial) {
    throw new Error(
      'HTML generation requires one complete saved execution. Select its execution ID without a scenario filter.',
    );
  }
  const [execution] = results.executions;
  if (!execution) {
    throw new Error('No saved execution is available for this report.');
  }
  const [template, style, printStyle, script, viewsScript, logo, agentLogos] = await Promise.all([
    readFile(assetPath('template.html'), 'utf8'),
    readFile(assetPath('report.css'), 'utf8'),
    readFile(assetPath('report-print.css'), 'utf8'),
    evaluationRuntimeProgram('results/html/report'),
    evaluationRuntimeProgram('results/html/report-app/report-views'),
    readFile(assetPath('logo.svg'), 'utf8'),
    Promise.all(
      execution.agents.map((agent) =>
        readFile(assetPath(`logos/${logos[agent.kind]}.svg`), 'utf8'),
      ),
    ),
  ]);
  const { rows, groups } = renderScenarioTable(execution);
  const analysis = renderAnalysis(execution, groups);
  const details = await Promise.all(
    groups.map(async (group) => {
      const trials: string[] = [];
      for (const trial of group.trials) {
        const retainedUsage = options.retainedUsage?.get(trial.trial.trial_id);
        const retained = options.retainedTraces?.find(
          (trace) =>
            trace.trial_id === trial.trial.trial_id && trace.attempt === trial.trial.attempt,
        );
        trials.push(
          renderTrialDetails(execution.directory, trial, {
            evaluationId: results.evaluation_id,
            candidateName: execution.candidate.name,
            interface: execution.interface,
            ...(retainedUsage ? { retainedUsage } : {}),
            harnessLogo: (agentLogos[trial.trial.coding_agent_index] ?? '').replace(
              '<svg ',
              '<svg class="client-logo" aria-hidden="true" ',
            ),
            trace: retained
              ? renderPublicTrace(retained, agentLogos[trial.trial.coding_agent_index] ?? '')
              : options.retainedTraces
                ? '<p>Trace unavailable in the saved evidence.</p>'
                : await renderTrace(
                    execution.directory,
                    trial,
                    (agentLogos[trial.trial.coding_agent_index] ?? '').replace(
                      '<svg ',
                      '<svg class="client-logo" aria-hidden="true" ',
                    ),
                    execution.runtime.working_directory,
                    options.secrets,
                  ),
            attempts: group.trials,
          }),
        );
      }
      return `<template id="${group.id}" data-title="${html(group.title)}">${trials.join('')}</template>`;
    }),
  );
  const criticalWarnings = [
    ...(execution.status === 'running'
      ? ['This execution is still active. Results may change.']
      : []),
    ...(execution.failure
      ? [`${execution.failure.code}: ${execution.failure.message} ${execution.failure.hint}`]
      : []),
    ...execution.finalization_errors.map(
      (error) => `${error.code}: ${error.message} ${error.hint}`,
    ),
    ...(execution.grading_errors.length
      ? [
          `${String(execution.grading_errors.length)} grade${execution.grading_errors.length === 1 ? '' : 's'} unavailable`,
        ]
      : []),
  ];
  const scenarioCount = new Set(execution.trials.map((entry) => entry.scenario.id)).size;
  const outcomes = [
    { label: 'passed', count: execution.summary.passed, style: 'pass', icon: 'Check' },
    { label: 'failed', count: execution.summary.failed, style: 'fail', icon: 'X' },
    {
      label: 'ungradable',
      count: execution.summary.ungradable,
      style: 'issue',
      icon: 'Question',
    },
    ...(execution.summary.errors
      ? [
          {
            label: 'errors',
            count: execution.summary.errors,
            style: 'issue',
            icon: 'WarningCircle',
          } as const,
        ]
      : []),
    ...(execution.summary.not_graded
      ? [
          {
            label: 'not graded',
            count: execution.summary.not_graded,
            style: 'incomplete',
            icon: 'Question',
          } as const,
        ]
      : []),
  ] as const;
  const parts: Record<string, string> = {
    TITLE: html(`${execution.name} — ${execution.execution_id}`),
    GENERATED: html(generatedAt),
    CLOSE: icon('X'),
    MOON: icon('Moon'),
    DOWNLOAD: icon('DownloadSimple'),
    SEARCHICON: icon('MagnifyingGlass'),
    STATUSICON: icon(
      criticalWarnings.length || execution.summary.ungradable ? 'WarningCircle' : 'Info',
    ),
    STYLE: `${style}\n${printStyle}`,
    SCRIPT: `${script}\n${viewsScript}`,
    LOGO: logo.replace('<svg ', '<svg class="logo" aria-label="Malm" role="img" '),
    INTERFACE: `<div class="interface-segment" role="group" aria-label="Evaluated interface">${(['cli', 'mcp', 'plugin'] as const).map((kind) => `<button type="button" ${kind === execution.interface ? 'aria-pressed="true"' : 'disabled aria-pressed="false"'}>${kind.toUpperCase()}</button>`).join('')}</div>`,
    CANDIDATE: `${html(execution.name)} <span class="candidate-name">${html(`${execution.candidate.name} ${execution.candidate.version ?? ''}`.trim())}</span>${execution.candidate.format ? ` <span class="candidate-name">${html(execution.candidate.format)} / ${String(execution.candidate.components?.skills.length ?? 0)} skills / ${String(execution.candidate.components?.mcp_servers.length ?? 0)} declared MCP servers / ${String(execution.candidate.components?.extensions.length ?? 0)} extensions</span>` : ''}`,
    EXECUTIONSTATUS: html(`Execution ${execution.status}`),
    PRINTCONTEXT: `<p>Execution ${html(execution.status)}</p>${criticalWarnings.map((warning) => `<p class="notice">${html(warning)}</p>`).join('')}`,
    COLUMNS: execution.agents
      .map(
        (agent, index) =>
          `<th scope="col"><div class="client">${(agentLogos[index] ?? '').replace('<svg ', '<svg class="client-logo" aria-hidden="true" ')}${names[agent.kind]}</div><div class="model">${html(agent.model)}</div></th>`,
      )
      .join(''),
    SCENARIOS: rows,
    REPORTTABS: analysis.tabs,
    TAKEAWAY: analysis.takeaway,
    ANALYSIS: analysis.panels,
    ANALYSISSOURCES: analysis.sources,
    SUMMARY: `<div class="summary-row"><div>${outcomes.map((outcome) => `<span class="outcome ${outcome.style}" aria-label="${String(outcome.count)} ${outcome.label}">${icon(outcome.icon)}<strong aria-hidden="true">${String(outcome.count)}</strong></span>`).join('')}</div><div class="info-tip outcome-info"><button class="tooltip-trigger" aria-label="Trial outcome details" aria-describedby="outcome-details">${icon('Info')}</button><div class="popover" role="tooltip" id="outcome-details">${outcomes.map((outcome) => `<p>${String(outcome.count)} ${outcome.label}</p>`).join('')}<p>${String(scenarioCount)} cases, ${String(execution.agents.length)} harness/model configurations, ${String(execution.summary.total)} trials.</p></div></div></div>`,
    WARNINGS: `<p>${String(execution.summary.failed)} failed trials</p><p>${String(execution.summary.ungradable)} could not be graded</p>${criticalWarnings
      .slice(0, 3)
      .map((warning) => `<p>${html(warning.slice(0, 180))}${warning.length > 180 ? '…' : ''}</p>`)
      .join(
        '',
      )}${criticalWarnings.length > 3 ? `<p>${String(criticalWarnings.length - 3)} more execution issues</p>` : ''}`,
    DETAILS: details.join(''),
    SEARCH:
      '<input id="search" type="search" placeholder="Search cases…" aria-label="Search cases" />',
    PAGINATION:
      scenarioCount > 10
        ? '<div class="pagination"><span id="count"></span><div><select id="page-size" aria-label="Cases per page"><option value="10">10 / page</option><option value="25">25 / page</option><option value="50">50 / page</option></select><button id="previous" aria-label="Previous page">‹</button><span id="page" aria-live="polite"></span><button id="next" aria-label="Next page">›</button></div></div>'
        : '',
    PDFDOWNLOAD: options.pdfAvailable
      ? '<a class="download-pdf" href="./report.pdf" download>Download PDF</a>'
      : '',
  };
  // Replace once: user content containing {{TOKENS}} is never interpreted as a template.
  return template.replaceAll(
    /\{\{([A-Z]+)\}\}/gu,
    (placeholder, key: string) => parts[key] ?? placeholder,
  );
};
