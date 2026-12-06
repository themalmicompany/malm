import { escapeHtml as html, interfaceCallCount, type ReportTrial } from '../state/html-format.ts';
import { scenarioResultLabel } from '../../../grading/shared/scenario-result.ts';
import { hasNoMatchingCall } from './render-requirement-details.ts';
import { icon } from '../icons.ts';

export const resultReason = (entry: ReportTrial): string => {
  if (entry.interruption) {
    return entry.interruption.message;
  }
  if (entry.trial.status === 'failed' || entry.grade?.basis?.task_outcome === 'failed') {
    return 'Trial execution failed. Inspect the execution evidence before retrying.';
  }
  const findings = entry.grade?.checks.findings ?? [];
  if (!entry.grade) {
    return 'No grade is available for this trial.';
  }
  if (entry.result === 'passed') {
    return entry.grade.reviews.length
      ? 'Every configured check and AI-reviewed expectation passed.'
      : 'Every configured check passed.';
  }
  if (entry.result === 'failed') {
    const failed = findings.filter((finding) => finding.verdict === 'fail');
    const failedReviews = entry.grade.reviews.filter((review) => review.grade === 'failed');
    if (
      failed.length &&
      !failedReviews.length &&
      failed.every(
        (finding) =>
          hasNoMatchingCall(finding) &&
          (entry.scenario.requirements ?? []).some(
            (requirement) =>
              requirement.id === finding.requirement_id && requirement.kind === 'mcp',
          ),
      )
    ) {
      return 'Required MCP calls were not recorded';
    }
    const failedParts = [
      failed.length
        ? `${String(failed.length)} of ${String(findings.length)} configured checks failed.`
        : '',
      failedReviews.length
        ? `${String(failedReviews.length)} AI-reviewed expectations failed.`
        : '',
    ];
    return failedParts.filter(Boolean).join(' ');
  }
  if (entry.result === 'ungradable') {
    const unresolved = [];
    if (findings.some((finding) => finding.verdict === 'ungradable')) {
      unresolved.push('Automated checks lack sufficient evidence.');
    }
    if (entry.grade.reviews.some((review) => review.grade === 'ungradable')) {
      unresolved.push('Independent review lacks sufficient evidence to verify an expectation.');
    }
    return unresolved.join(' ');
  }
  if (entry.result === 'error') {
    return 'The grader encountered an error while assessing this trial.';
  }
  return 'This trial has not been graded.';
};

export type RetainedTaskUsage = {
  input_tokens: number;
  cache_tokens: number | null;
  output_tokens: number;
  cost_usd: number | null;
};

export const renderTrialSummary = (
  entry: ReportTrial,
  retainedUsage?: RetainedTaskUsage,
): string => {
  const { trial, result } = entry;
  const resultClass = result === 'passed' ? 'pass' : result === 'failed' ? 'fail' : 'issue';
  const callCount = interfaceCallCount(entry);
  const task = 'steps' in entry.evidence.harbor ? entry.evidence.harbor.steps.task : null;
  const usageSource = retainedUsage ?? task?.usage;
  const input = usageSource?.input_tokens;
  const output = usageSource?.output_tokens;
  const total = input != null && output != null ? input + output : null;
  const count = (value: number | null | undefined): string =>
    value == null ? 'Unavailable' : value.toLocaleString('en-US');
  const reviewStatus =
    entry.judging.status === 'pending' && entry.judging.evidence_ready_at
      ? 'Awaiting independent grading'
      : entry.judging.status === 'error'
        ? 'Failed'
        : entry.judging.status;
  const usage = [
    ['Total tokens', count(total)],
    ['Input', count(input)],
    ['Of which cached', count(usageSource?.cache_tokens)],
    ['Output', count(output)],
  ];
  return `<section class="trial-overview">
    <p class="result-line ${resultClass}">${html(scenarioResultLabel[result])}</p>
    <dl class="execution-facts">
      <div><dt>Execution</dt><dd>${html(trial.status.charAt(0).toUpperCase() + trial.status.slice(1))}</dd></div>
      ${entry.grade?.basis?.task_outcome ? `<div><dt>Task</dt><dd>${html(entry.grade.basis.task_outcome)}</dd></div>` : ''}
      <div><dt>Independent review</dt><dd>${html(reviewStatus)}: ${html(entry.judging.completed)} of ${html(entry.judging.required)} completed</dd></div>
      <div><dt>Interface calls</dt><dd>${callCount && callCount.coverage !== 'unavailable' ? `${html(callCount.confirmed_calls)}${callCount.coverage === 'complete' ? '' : ' or more'}` : 'Unavailable'}</dd></div>
    </dl>
    <section class="task-usage"><h3>Task usage <span class="info-tip"><button type="button" class="tooltip-trigger" aria-label="About task usage" aria-describedby="${html(trial.trial_id)}-usage-tip">${icon('Info')}</button><span class="popover" role="tooltip" id="${html(trial.trial_id)}-usage-tip">Task execution only. Excludes agent observations. Cached tokens are included in input.</span></span></h3>
    <dl>${usage.map(([label, value]) => `<div><dt>${html(label)}</dt><dd>${html(value)}</dd></div>`).join('')}</dl></section>
  </section>`;
};
