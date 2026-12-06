import { escapeHtml as html, type ReportTrial } from '../state/html-format.ts';
import { icon } from '../icons.ts';
import { renderMarkdown } from '../render-markdown.ts';

export const renderExpectationReviews = (_directory: string, entry: ReportTrial): string => {
  const expectations = entry.scenario.expectations ?? [];
  if (!expectations.length) {
    return '';
  }
  const label = 'Independent review';
  const description =
    'A separate reviewer graded frozen task evidence. Experience feedback does not determine this grade.';
  const reviews = expectations
    .map((expectation) => {
      const review = entry.grade?.reviews.find((item) => item.expectation_id === expectation.id);
      const status = review?.grade;
      return `<article class="expectation-review"><p class="context-note">Expectation</p><div class="markdown">${renderMarkdown(expectation.text)}</div>${review ? `<p class="context-note"><span class="${status === 'passed' ? 'pass' : status === 'failed' ? 'fail' : 'issue'}" aria-label="${html(status)}">${icon(status === 'passed' ? 'Check' : status === 'failed' ? 'X' : 'Question')}</span> Independent review</p><div class="markdown">${renderMarkdown(review.explanation)}</div>` : '<p>No saved review.</p>'}</article>`;
    })
    .join('');
  return `<section class="agent-expectation-review"><h4>${label} <span class="info-tip"><button type="button" class="tooltip-trigger" aria-label="About independent review" aria-describedby="${html(entry.trial.trial_id)}-review-tip">${icon('Info')}</button><span class="popover" role="tooltip" id="${html(entry.trial.trial_id)}-review-tip">${description}</span></span></h4>${reviews}</section>`;
};

export const renderAgentFeedback = (_directory: string, entry: ReportTrial): string => {
  const feedback = 'debrief' in entry.evidence ? entry.evidence.debrief : null;
  if (!feedback) {
    return '<p>Experience feedback not collected.</p>';
  }
  if (feedback.status !== 'available') {
    return `<p>${html(feedback.status)}</p><p>${html(feedback.reason)}</p>`;
  }
  const usage = feedback.data.interface_usage;
  const usageSummary = usage
    ? `<blockquote class="markdown">${renderMarkdown(usage.explanation)}</blockquote>`
    : '<p>Interface usage feedback was unavailable.</p>';
  const issues = feedback.data.issues?.length
    ? `<div class="notice"><strong>Some feedback could not be used</strong><ul>${feedback.data.issues.map((issue) => `<li>${html(issue)}</li>`).join('')}</ul></div>`
    : '';
  const friction =
    feedback.data.friction
      .map(
        (item) =>
          `<article class="feedback-card"><strong>${html(item.interaction)}</strong><p>${html(item.observation)}</p><p>${html(item.impact)}</p>${item.suggested_improvement ? `<p><strong>Agent suggestion (not independently verified)</strong><br>${html(item.suggested_improvement)}</p>` : ''}</article>`,
      )
      .join('') || '<p>No friction reported.</p>';
  const helpful = feedback.data.helpful
    .map(
      (item) =>
        `<article class="feedback-card"><strong>${html(item.interaction)}</strong><p>${html(item.observation)}</p><p>${html(item.benefit)}</p></article>`,
    )
    .join('');
  return `${issues}${usageSummary}${friction}${helpful}`;
};
