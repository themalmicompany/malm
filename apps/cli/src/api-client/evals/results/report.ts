import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { Grade } from '@malm/eval-contracts';
import { readLocalJson, writeLocalFile } from '../../files/local.ts';
import { reportPointerSchema } from './results.schema.ts';

export const retainedReportPath = async (
  directory: string,
  files: readonly { path: string }[],
  revision?: string,
) => {
  if (!revision && files.some((file) => file.path === 'results/current.json')) {
    ({ revision } = await readLocalJson(
      join(directory, 'results/current.json'),
      reportPointerSchema,
    ));
  }
  if (!revision) {
    return null;
  }
  const path = `results/revisions/${revision}/report.html`;
  return files.some((file) => file.path === path) ? path : null;
};

const escapeHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const reportUrl = (path: string) => path.split('/').map(encodeURIComponent).join('/');

export type DownloadReportTrial = {
  scenario: string;
  agent: string;
  repetition: number;
  status: string;
  verdict: string;
  report: string | null;
  evidence: string | null;
  savedGrade: string | null;
  savedReviews?: Grade['reviews'];
};

export const writeDownloadReport = async (
  output: string,
  name: string,
  selection: DownloadReportTrial[] | string,
  hasSummary: boolean,
) => {
  const trials = typeof selection === 'string' ? [] : selection;
  const [first] = trials;
  const single =
    typeof selection === 'string'
      ? selection
      : trials.length === 1 && !first?.savedGrade
        ? first?.report
        : null;
  const hasDetails =
    Boolean(first?.savedGrade) || (trials.length > 1 && trials.some((trial) => trial.evidence));
  if (!single && !hasDetails) {
    return;
  }
  const summaryPath = hasSummary ? 'execution-summary.html' : null;
  const report = join(output, 'report.html');
  if (summaryPath) {
    await rename(report, join(output, summaryPath));
  }
  const title = escapeHtml(name);
  const redirect = single ? `<meta http-equiv="refresh" content="0;url=${reportUrl(single)}">` : '';
  const content = single
    ? `<p><a href="${reportUrl(single)}">Open the trial report</a></p>`
    : `<table><caption>Selected trials</caption>
<thead><tr><th scope="col">Scenario</th><th scope="col">Agent and model</th><th scope="col">Repeat</th><th scope="col">Task status</th><th scope="col">Grade</th><th scope="col">Report and evidence</th></tr></thead>
<tbody>${trials
        .map((trial) => {
          const reportLabel = trial.savedGrade ? 'Original trial report' : 'Trial report';
          const grade = trial.savedGrade
            ? `<a href="${reportUrl(trial.savedGrade)}">${escapeHtml(trial.verdict)}</a>`
            : escapeHtml(trial.verdict);
          const reviews = trial.savedReviews?.length
            ? `<details><summary>Independent reviews</summary><ul>${trial.savedReviews.map((review) => `<li><strong>${escapeHtml(review.expectation_id)}</strong> — ${escapeHtml(review.grade)}. ${escapeHtml(review.explanation)}</li>`).join('')}</ul></details>`
            : '';
          const reportLink = trial.report
            ? `<a href="${reportUrl(trial.report)}">${reportLabel}</a> · `
            : '';
          const evidenceLink = trial.evidence
            ? `<a href="${reportUrl(trial.evidence)}/">Retained files</a>`
            : 'No native evidence';
          return `<tr>
<th scope="row">${escapeHtml(trial.scenario)}</th><td>${escapeHtml(trial.agent)}</td>
<td>${String(trial.repetition)}</td><td>${escapeHtml(trial.status)}</td><td>${grade}${reviews}</td>
<td>${reportLink}${evidenceLink}</td></tr>`;
        })
        .join('')}</tbody></table>`;
  await writeLocalFile(
    report,
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${redirect}
<title>${title} | Malm evaluation report</title>
<style>body{font:1rem system-ui,sans-serif;margin:2rem;color-scheme:light dark}table{border-collapse:collapse;text-align:left}caption{text-align:left;margin-bottom:1rem}th,td{padding:.6rem;border-bottom:1px solid GrayText;vertical-align:top}</style>
</head><body><main><h1>${title}</h1>${content}</main></body></html>
`,
    true,
  );
  return summaryPath;
};
