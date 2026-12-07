import { escapeHtml as html, type ReportTrial } from '../state/html-format.ts';
import {
  renderTrialSummary,
  resultReason,
  type RetainedTaskUsage,
} from './render-trial-summary.ts';
import { renderCheckDetails } from './render-requirement-details.ts';
import { renderMarkdown } from '../render-markdown.ts';
import { renderAgentFeedback, renderExpectationReviews } from './render-agent-feedback.ts';
import { icon, interfaceIcon } from '../icons.ts';
import { renderAttemptMenu } from './render-scenario-table.ts';

export const renderTrialDetails = (
  directory: string,
  entry: ReportTrial,
  context: {
    evaluationId: string;
    candidateName: string;
    interface: 'cli' | 'mcp' | 'plugin';
    harnessLogo: string;
    trace: string;
    retainedUsage?: RetainedTaskUsage;
    attempts?: ReportTrial[];
  },
): string => {
  const { trial, grade, evidence } = entry;
  const harbor = evidence.harbor;
  const names = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };
  const title = entry.scenario.id.replaceAll(/[-_]+/gu, ' ');
  const failure =
    'failure' in harbor && harbor.failure
      ? `<p class="notice">${html(harbor.failure.exception_type)}: ${html(harbor.failure.exception_message)}</p>`
      : '';
  const task = 'steps' in harbor ? harbor.steps.task : null;
  const usage = context.retainedUsage ?? task?.usage;
  const cost = usage?.cost_usd;
  // Zero cost with zero tokens means no model call was priced, not a free run.
  const costMeasured =
    cost != null && !(cost === 0 && !usage?.input_tokens && !usage?.output_tokens);
  const planAuth = entry.auth_method === 'chatgpt-plan' || entry.auth_method === 'claude-plan';
  const planRerunNote =
    entry.auth_method === 'claude-plan'
      ? 'Plan executions cannot be rerun from the hosted service. Rerun against a local Malm server: <code>malm --profile local eval execute --evaluation &lt;evaluation_id&gt; --claude-plan</code>'
      : 'Plan executions cannot be rerun from the hosted service. No supported rerun path exists for this plan.';
  const authLabel =
    entry.auth_method === 'chatgpt-plan'
      ? 'ChatGPT plan'
      : entry.auth_method === 'claude-plan'
        ? 'Claude plan'
        : 'API key';
  const costLabel = planAuth
    ? 'Not applicable (plan)'
    : costMeasured
      ? `$${cost.toFixed(4)}`
      : 'Not measured';
  const interruption = entry.interruption
    ? `<p class="notice">${html(entry.interruption.code)}: ${html(entry.interruption.message)} ${html(entry.interruption.hint)}</p>`
    : '';
  const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
  const menuId = `${trial.trial_id}-attempts`;
  const attempts = context.attempts ?? [entry];
  const rerunTrials = attempts
    .filter(
      (attempt) => attempt.record_status === 'available' && attempt.trial.status !== 'not_started',
    )
    .map(({ trial: attempt }) => `--trial ${quote(attempt.trial_id)}`);
  const rerunCommand = `malm execution rerun --evaluation ${quote(context.evaluationId)} --execution ${quote(trial.execution_id)} ${rerunTrials.join(' ')}`;
  return `<section class="trial-detail" data-attempt="${html(trial.trial_id)}">
    <div class="task-identity"><p class="candidate-name">${html(context.candidateName)}</p>
    <h2>${html(title.charAt(0).toUpperCase() + title.slice(1))}</h2>
    <div class="task-prompt markdown">${renderMarkdown(entry.scenario.prompt)}</div></div>
    <div class="attempt-metadata">
      <div class="harness-identity">${context.harnessLogo}<div><span>Harness</span><p>${names[entry.coding_agent.kind]}${trial.observed_coding_agent_version ? ` ${html(trial.observed_coding_agent_version)}` : ''}</p></div></div>
      <div><span>Model</span><p class="mono">${html(entry.coding_agent.model)}</p></div>
      <div><span>Authentication</span><p>${html(authLabel)}</p></div>
      <div><span>Interface</span><p class="interface-identity">${interfaceIcon(context.interface)}${html(context.candidateName)}</p></div>
      <div><span>Task time</span><p class="mono">${task?.duration_seconds == null ? 'Unavailable' : `${task.duration_seconds.toFixed(1)} s`}</p></div>
      <div><span>Cost (USD)</span><p class="mono">${html(costLabel)}</p></div>
      ${attempts.length > 1 ? `<div class="attempt-picker"><button type="button" data-result="${html(entry.result)}" popovertarget="${html(menuId)}" aria-label="Choose trial, current trial ${html(trial.repetition)}">${icon(entry.result === 'passed' ? 'Check' : entry.result === 'failed' ? 'X' : 'Question')} Trial ${html(trial.repetition)} ${icon('CaretDown')}</button>${renderAttemptMenu(attempts, menuId)}</div>` : ''}
    </div>
    ${
      planAuth
        ? `<p class="rerun-note">${planRerunNote}</p>`
        : rerunTrials.length
          ? `<div class="rerun-action">
      <button type="button" data-copy-rerun="${html(rerunCommand)}" title="Copy a command to rerun the saved trials for this scenario and model">Copy cell rerun command</button>
      <span role="status" aria-live="polite"></span>
      <code hidden>${html(rerunCommand)}</code>
    </div>`
          : ''
    }
    <div class="detail-columns">${renderTrialSummary(entry, context.retainedUsage)}
      <div class="detail-content">
        <div class="detail-tabs" role="tablist" aria-label="Trial evidence">
          <button type="button" role="tab" data-tab="feedback" id="${html(trial.trial_id)}-feedback-tab" aria-controls="${html(trial.trial_id)}-feedback" aria-selected="true">${icon('ListBullets')} Feedback</button>
          <button type="button" role="tab" data-tab="trace" id="${html(trial.trial_id)}-trace-tab" aria-controls="${html(trial.trial_id)}-trace" aria-selected="false" tabindex="-1">${icon('TreeStructure')} Trace</button>
        </div>
        <section data-panel="feedback" role="tabpanel" id="${html(trial.trial_id)}-feedback" aria-labelledby="${html(trial.trial_id)}-feedback-tab" tabindex="0">
          <h3 class="finding-title">${html(resultReason(entry))}</h3>
          ${interruption}
          ${trial.reason ? `<p class="notice">${html(trial.reason)}</p>` : ''}
          <h4>Requirements</h4>
          ${renderCheckDetails(entry.scenario.requirements ?? [], grade?.checks.findings ?? [])}
          ${failure}
          ${renderExpectationReviews(directory, entry)}
          <section class="agent-observation"><div class="feedback-heading"><h4>Interface experience <span class="info-tip"><button type="button" class="tooltip-trigger" aria-label="About interface experience" aria-describedby="${html(trial.trial_id)}-experience-tip">${icon('Info')}</button><span class="popover" role="tooltip" id="${html(trial.trial_id)}-experience-tip">The task agent reported this experience. It does not determine the grading result.</span></span></h4><button type="button" data-show-trace class="supporting-trace" aria-label="View supporting trace" title="View supporting trace">${icon('TreeStructure')}</button></div>
            ${renderAgentFeedback(directory, entry)}
          </section>
        </section>
        <section data-panel="trace" role="tabpanel" id="${html(trial.trial_id)}-trace" aria-labelledby="${html(trial.trial_id)}-trace-tab" tabindex="0" hidden>
          ${context.trace}
        </section>
      </div>
    </div>
  </section>`;
};
