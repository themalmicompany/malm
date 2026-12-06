import type { AnalysisEvidence, AnalystOutput, SavedAnalysis } from '@malm/eval-contracts';
import { escapeHtml as html, type ReportExecution } from '../state/html-format.ts';
import type { renderScenarioTable } from './render-scenario-table.ts';
import { icon } from '../icons.ts';

const support = {
  recorded_result: 'Recorded result',
  interaction: 'Trace evidence',
  agent_reported: 'Agent report (unverified)',
};
const outcome = {
  passed: 'pass',
  failed: 'fail',
  error: 'issue',
  not_graded: 'incomplete',
  ungradable: 'issue',
};
const outcomeLabel = {
  passed: 'Passed',
  failed: 'Failed',
  error: 'Errors',
  not_graded: 'Not graded',
  ungradable: 'Ungradable',
};

/** Show the exact cited span for a `…/chars/<n>` locator instead of the raw offset. */
const locatorLabel = (evidence: AnalysisEvidence) => {
  const match = /\/chars\/(\d+)$/u.exec(evidence.locator);
  if (!match) {
    return evidence.locator;
  }
  const start = Number(match[1]);
  return `${evidence.locator.slice(0, evidence.locator.length - match[0].length)} characters ${String(start)}–${String(start + evidence.excerpt.length)}`;
};

/** Trial, attempt, grade and the exact source/origin hashes that identify one citation. */
const citationIdentity = (evidence: AnalysisEvidence) =>
  `${html(evidence.origin?.trial_id ?? evidence.trial_id)}${evidence.origin ? ` / attempt ${String(evidence.origin.attempt)}` : ''}${evidence.grade_id ? ` / ${html(evidence.grade_id)}` : ''}`;

const citationHashes = (evidence: AnalysisEvidence) =>
  `Source SHA-256 <code>${html(evidence.source_sha256)}</code>${
    evidence.origin
      ? ` / checkpoint SHA-256 <code>${html(evidence.origin.checkpoint_sha256)}</code>`
      : ''
  }`;

/** Render saved synthesis and checked excerpts; no model or live service is involved. */
export const renderAnalysis = (
  execution: Pick<ReportExecution, 'analysis' | 'execution_id' | 'takeaway'>,
  groups: ReturnType<typeof renderScenarioTable>['groups'],
) => {
  const view = execution.analysis;
  const result = view?.status === 'ready' ? view.result : null;
  const evidenceAction = (evidence: AnalysisEvidence) => {
    const group = groups.find((group) =>
      group.trials.some((entry) => entry.trial.trial_id === evidence.trial_id),
    );
    // A bundle report has no trial groups, so its button opens the frozen template itself.
    const action = group
      ? `<button type="button" data-analysis-evidence="${html(evidence.id)}" data-detail="${html(group.id)}" data-open-attempt="${html(evidence.trial_id)}">View evidence</button>`
      : groups.length === 0
        ? `<button type="button" data-analysis-evidence="${html(evidence.id)}" data-open-attempt="${html(evidence.trial_id)}">View source</button>`
        : '<p>Trial detail unavailable.</p>';
    return `<li><span>${html(evidence.kind)}: ${html(locatorLabel(evidence))}</span>
      <p class="analysis-meta">${citationIdentity(evidence)}</p>
      <p class="analysis-meta">${citationHashes(evidence)}</p>
      <pre>${html(evidence.excerpt)}</pre>
      ${evidence.truncated ? '<p>Source excerpt truncated; full-history claims are unsupported.</p>' : ''}
      ${action}</li>`;
  };
  const citations = (saved: SavedAnalysis, ids: string[], context: string) => {
    const entries = ids.flatMap((id) => {
      const evidence = saved.evidence.find((entry) => entry.id === id);
      return evidence ? [evidence] : [];
    });
    return `<details class="analysis-evidence"><summary>${icon('CaretDown')}Evidence <span class="analysis-meta">${String(entries.length)}</span></summary><div class="analysis-context">${context}<ul>${entries.map(evidenceAction).join('')}</ul></div></details>`;
  };
  const state = `<p class="analysis-empty" role="status">${html(view?.reason ?? 'Analysis has not been run.')}</p>
    <p class="analysis-meta">Analyze saved evidence: <code>malm analysis start --evaluation &lt;evaluation-id&gt; --execution ${html(execution.execution_id)} --yes</code></p>`;
  const hasFailure = (ids: string[]) =>
    ids.some((id) =>
      result?.facts.some(
        (fact) =>
          fact.id === id &&
          fact.count > 0 &&
          (fact.outcome === 'failed' || fact.outcome === 'error'),
      ),
    );
  const facts = (ids: string[]) =>
    `<ul class="analysis-facts" aria-label="Linked trial outcomes">${ids
      .map((id) => {
        const fact = result?.facts.find((entry) => entry.id === id);
        return fact
          ? `<li class="analysis-fact" title="${html(fact.label)}"><strong class="${outcome[fact.outcome]}">${String(fact.count)}<span class="analysis-denominator">/${String(fact.total)}</span></strong> <span>${outcomeLabel[fact.outcome]}</span></li>`
          : '';
      })
      .join('')}</ul>`;
  const proposal = (item: AnalystOutput['recommendations'][number]) =>
    `<div class="analysis-next-step" id="recommendation-${html(item.id)}" tabindex="-1"><h4>${html(item.title)}</h4><p>${html(item.proposed_change)}</p><p><strong>How to test</strong> ${html(item.validation)}</p></div>`;
  const proposalHeading = `<h3>${icon('ListBullets')}Hypothesis <span class="analysis-status">Untested</span></h3>`;
  const measurements = (finding: AnalystOutput['findings'][number]) =>
    `<ul class="analysis-measurements">${(result?.measurements ?? [])
      .filter(
        (item) =>
          finding.measurement_ids?.some((id) => item.id === id) ||
          (item.pattern_id && finding.pattern_ids?.some((id) => item.pattern_id === id)),
      )
      .map(
        (item) =>
          `<li><strong>${item.value === null ? 'Unavailable' : html(String(item.value))}${item.kind === 'pattern' ? ` / ${String(item.sample_size)} observed trials` : ''}</strong> ${html(item.label)}<span class="analysis-meta">${html(item.run_label)}. ${String(item.complete_trials)} complete traces, ${String(item.partial_trials)} partial, ${String(item.missing_trials)} missing.</span></li>`,
      )
      .join('')}</ul>`;
  const findingArticle = (finding: AnalystOutput['findings'][number]) => {
    const saved = result;
    if (!saved) {
      return '';
    }
    const recommendations =
      saved.output?.recommendations.filter((item) =>
        item.finding_ids.some((id) => id === finding.id),
      ) ?? [];
    const failed = hasFailure(finding.fact_ids);
    const reported = finding.evidence_ids.some((id) =>
      saved.evidence.some((entry) => entry.id === id && entry.support === 'agent_reported'),
    );
    const warning =
      finding.support === 'agent_reported'
        ? 'Unverified report'
        : reported
          ? 'Includes unverified agent reports'
          : null;
    return `<article class="analysis-finding" id="finding-${html(finding.id)}" tabindex="-1">
        <h2>${html(finding.title)}</h2>
        <div class="analysis-pair">
          <section class="analysis-observation${failed ? ' analysis-problem' : ''}" aria-label="What happened">
            <h3>${icon(failed ? 'WarningCircle' : 'Info')}What happened${warning ? `<span class="analysis-status">${warning}</span>` : ''}</h3>
            <p>${html(finding.observation)}</p><p class="analysis-impact">${html(finding.significance)}</p>
          </section>
          <section class="${recommendations.length ? 'analysis-proposal' : 'analysis-no-proposal'}" aria-label="Hypothesis">
            ${recommendations.length ? `${proposalHeading}${recommendations.map(proposal).join('')}` : '<h3>No change proposed</h3><p>No supported change suggested for this finding.</p>'}
          </section>
        </div>
        ${finding.fact_ids.length ? `<div class="analysis-finding-footer"><span class="analysis-meta">Linked trials</span>${facts(finding.fact_ids)}</div>` : ''}
        ${measurements(finding)}
        ${citations(
          saved,
          finding.evidence_ids,
          `<p class="analysis-meta">${html(support[finding.support])} / Attribution: ${html(finding.attribution.replaceAll('_', ' '))}</p>${finding.limitations.map((limit) => `<p class="analysis-limitation">${html(limit)}</p>`).join('')}<ul>${finding.fact_ids
            .map((id) => saved.facts.find((fact) => fact.id === id))
            .flatMap((fact) => (fact ? [`<li>${html(fact.label)}</li>`] : []))
            .join('')}</ul>`,
        )}
      </article>`;
  };
  const section = (title: string, findings: AnalystOutput['findings']) =>
    findings.length
      ? `<section class="analysis-group"><h2>${title}</h2>${findings.map(findingArticle).join('')}</section>`
      : '';
  const insights = result?.output
    ? result.output.findings.length
      ? `${section(
          'Supported findings',
          result.output.findings.filter((finding) => finding.support !== 'agent_reported'),
        )}${section(
          'Agent feedback (unverified)',
          result.output.findings.filter((finding) => finding.support === 'agent_reported'),
        )}`
      : '<section class="analysis-group"><h2>No findings</h2><p role="status">The analyst recorded no supported findings for the analyzed trials.</p></section>'
    : state;
  const notice =
    view?.reason && result
      ? `<p class="analysis-notice" role="status">${html(view.reason)}</p>`
      : '';
  return {
    tabs: `<nav class="report-tabs" role="tablist" aria-label="Report views">${['results', 'insights'].map((name, index) => `<button type="button" role="tab" id="report-tab-${name}" aria-controls="report-${name}" aria-selected="${String(index === 0)}" tabindex="${index === 0 ? '0' : '-1'}" data-report-tab="${name}">${name.charAt(0).toUpperCase() + name.slice(1)}</button>`).join('')}</nav>`,
    takeaway: execution.takeaway
      ? `<div class="report-takeaway"><p class="${execution.takeaway.outcome === 'passed' ? 'pass' : execution.takeaway.outcome === 'failed' ? 'fail' : 'issue'}">${html(execution.takeaway.text)}</p>${result?.output?.findings.length ? '<button type="button" class="analysis-link" data-report-view="insights">See findings →</button>' : ''}</div>`
      : '',
    panels: `<section id="report-insights" class="analysis-panel" data-report-panel="insights" role="tabpanel" aria-labelledby="report-tab-insights" tabindex="0" hidden><h2 class="sr-only">Insights</h2>${notice}${insights}</section>`,
    sources: result
      ? result.evidence
          .map(
            (entry) =>
              `<template id="analysis-source-${html(entry.id)}"><section class="analysis-source"><h3>${html(support[entry.support])}: ${html(locatorLabel(entry))}</h3><p class="analysis-meta">${citationIdentity(entry)}</p><p class="analysis-meta">${citationHashes(entry)}</p><pre>${html(entry.excerpt)}</pre>${entry.truncated ? '<p>Partial source excerpt.</p>' : ''}</section></template>`,
          )
          .join('')
      : '',
  };
};
