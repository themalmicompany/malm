import { readFile } from 'node:fs/promises';
import type { SavedAnalysis, controllerExecutionSummarySchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import {
  renderControllerSummary,
  controllerReportStyle,
} from '../../html/render-controller-report.ts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { renderAnalysis } from '../../html/components/render-analysis.ts';
import { escapeHtml as html } from '../../html/state/html-format.ts';

declare const MALM_EVAL_RUNTIME_URL: string | undefined;

/** Reuse the native insight UI for an offline comparison, with explicit source provenance. */
export const renderBundleAnalysis = async (
  record: SavedAnalysis,
  summary?: z.infer<typeof controllerExecutionSummarySchema>,
) => {
  const [css, print, script] = await Promise.all([
    readFile(evaluationRuntimeFile('results/html/report.css'), 'utf8'),
    readFile(evaluationRuntimeFile('results/html/report-print.css'), 'utf8'),
    readFile(
      evaluationRuntimeFile(
        typeof MALM_EVAL_RUNTIME_URL === 'undefined'
          ? 'results/html/report-app/report-views.ts'
          : 'results/html/report-app/report-views.js',
      ),
      'utf8',
    ),
  ]);
  const rendered = renderAnalysis(
    {
      execution_id: record.analysis_id,
      analysis: {
        status: record.status === 'completed' ? 'ready' : 'failed',
        result: record.status === 'completed' ? record : null,
        last_attempt: { analysis_id: record.analysis_id, status: record.status },
        reason:
          record.status === 'completed'
            ? summary
              ? null
              : 'Comparison of retained execution snapshots. Tasks, agents and original grading policies may differ; this is not a controlled experiment.'
            : record.message,
      },
    },
    [],
  );
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Malm saved-evidence analysis</title><style>${css}\n${print}\n${controllerReportStyle}</style></head><body><main class="execution-summary">
    <header><h1>Saved-evidence analysis</h1></header>${rendered.tabs}
    <section id="report-results" class="analysis-panel" data-report-panel="results" role="tabpanel" aria-labelledby="report-tab-results" tabindex="0">${summary ? renderControllerSummary(summary) : ''}<h2>Sources</h2>${(record.sources ?? []).map((source) => `<article class="analysis-finding"><h3>${html(source.candidate)} / ${html(source.interface)}</h3><p>${html(source.execution_id)}</p><p>${html(source.grading_policy)}</p><p class="analysis-meta">SHA-256 ${html(source.source_sha256)}</p></article>`).join('')}<p>Source bundles and recorded grades were preserved. Measurements describe retained evidence and its coverage.</p></section>
    ${rendered.panels}<dialog id="result-detail"></dialog></main>${rendered.sources}<script>window.prepareMalmPrint=()=>{};
window.openMalmEvidence=(cell)=>{const template=document.getElementById('analysis-source-'+cell.dataset.analysisEvidence);const dialog=document.getElementById('result-detail');if(!template||!dialog){return;}const close=document.createElement('button');close.type='button';close.dataset.closeEvidence='';close.textContent='Close';dialog.replaceChildren(close,template.content.cloneNode(true));if(!dialog.open){dialog.showModal();}};
document.addEventListener('click',(event)=>{const button=event.target instanceof Element?event.target.closest('[data-analysis-evidence]'):null;if(button){window.openMalmEvidence(button);}if(event.target instanceof Element&&event.target.closest('[data-close-evidence]')){document.getElementById('result-detail')?.close();}});
${script}</script></body></html>`;
};
