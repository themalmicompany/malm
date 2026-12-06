import { readFile } from 'node:fs/promises';
import { controllerExecutionSummarySchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { evaluationRuntimeFile } from '../../runtime-file.ts';
import { escapeHtml as html } from './state/html-format.ts';
import { icon } from './icons.ts';

export const controllerReportStyle =
  '.execution-summary{height:auto;min-height:100dvh}.execution-summary .table-wrap{max-height:none}.execution-summary table{min-width:0}.execution-summary th{height:auto;position:static;vertical-align:middle}.execution-summary th[scope=row]{text-align:left}.execution-summary code{overflow-wrap:anywhere}';

/** Execution states and verified grade verdicts remain separate. */
export const renderControllerReport = async (
  input: z.infer<typeof controllerExecutionSummarySchema>,
) => {
  const summary = controllerExecutionSummarySchema.parse(input);
  const [style, printStyle] = await Promise.all([
    readFile(evaluationRuntimeFile('results/html/report.css'), 'utf8'),
    readFile(evaluationRuntimeFile('results/html/report-print.css'), 'utf8'),
  ]);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Malm execution ${html(summary.execution_id)}</title><style>${style}\n${printStyle}\n${controllerReportStyle}</style></head><body><main class="execution-summary">
<div class="theme-row"><button id="theme" aria-label="Toggle dark mode" aria-pressed="false">${icon('Moon')}</button></div>
<header><div class="brand"><div><h1>Execution ${html(summary.status)}</h1><p>${html(summary.execution_id)}</p></div></div><div class="header-actions"><button id="print-report">Print / Save PDF</button></div></header>
${renderControllerSummary(summary)}<footer><a href="https://malmhq.com/" class="credit">Evaluated with Malm</a></footer>
</main><script>const theme=document.getElementById('theme');function setTheme(dark){document.documentElement.classList.toggle('dark',dark);theme.setAttribute('aria-pressed',String(dark))}setTheme(matchMedia('(prefers-color-scheme: dark)').matches);theme.addEventListener('click',()=>setTheme(!document.documentElement.classList.contains('dark')));document.getElementById('print-report').addEventListener('click',()=>window.print());</script></body></html>`;
};

/** Shared code-owned Results content; analysis cannot rewrite the acknowledged grades. */
export const renderControllerSummary = (
  input: z.infer<typeof controllerExecutionSummarySchema>,
) => {
  const summary = controllerExecutionSummarySchema.parse(input);
  const command = `malm execution trials --evaluation ${summary.evaluation_id} --execution ${summary.execution_id}`;
  const states = ['completed', 'failed', 'cancelled', 'unknown'] as const;
  return `<section aria-label="Execution summary"><p>${html(summary.progress.total)} selected trials. Execution status describes task completion. Grade outcomes and their evidence remain in each native trial report.</p>
<div class="table-wrap" role="region" aria-label="Trial execution status" tabindex="0"><table><caption class="sr-only">Selected trial execution states</caption><thead><tr><th scope="col">Task state</th><th scope="col">Trials</th></tr></thead><tbody>${states.map((state) => `<tr><th scope="row">${html(state)}</th><td>${html(summary.progress[state])}</td></tr>`).join('')}</tbody></table></div>
${summary.grading ? `<p>Verified grades: ${html(summary.grading.passed)} passed, ${html(summary.grading.failed)} failed, ${html(summary.grading.incomplete)} incomplete. An incomplete grade does not establish a passing evaluation.</p>` : '<p>Grade totals are unavailable in this retained report. Read the native evidence before deciding whether the evaluation passed.</p>'}
${summary.result_entries ? `<p>${html(summary.result_entries)} selected attempts are indexed. Each entry states whether native evidence is available. Read every page and download exact attempts through the Malm CLI.</p>` : '<p>No trial process started. This execution has no native task evidence.</p>'}
<p><code>${html(command)}</code></p>
<p>Use the returned trial ID and attempt number with <code>malm execution download --evaluation ${html(summary.evaluation_id)} --execution ${html(summary.execution_id)} --trial &lt;trial-id&gt; --attempt &lt;number&gt; --output &lt;new-directory&gt;</code>.</p>
${summary.status === 'unknown' ? '<p class="notice">Some outcomes remain uncertain. Retained evidence does not authorize another task execution.</p>' : ''}
</section>`;
};
