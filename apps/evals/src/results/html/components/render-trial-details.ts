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

type TrialDetailContext = {
  evaluationId: string;
  candidateName: string;
  interface: 'cli' | 'mcp' | 'plugin';
  harnessLogo: string;
  trace: string;
  retainedUsage?: RetainedTaskUsage;
  attempts?: ReportTrial[];
};

const harnessNames = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };

const isPlanAuth = (entry: ReportTrial) =>
  entry.auth_method === 'chatgpt-plan' || entry.auth_method === 'claude-plan';

const authLabel = (entry: ReportTrial) =>
  entry.auth_method === 'chatgpt-plan'
    ? 'ChatGPT plan'
    : entry.auth_method === 'claude-plan'
      ? 'Claude plan'
      : 'API key';

const taskStep = (entry: ReportTrial) =>
  'steps' in entry.evidence.harbor ? entry.evidence.harbor.steps.task : null;

// Zero cost with zero tokens means no model call was priced, not a free run.
const unpriced = (
  cost: number,
  usage?: { input_tokens: number | null; output_tokens: number | null },
) => cost === 0 && !usage?.input_tokens && !usage?.output_tokens;

const costLabel = (entry: ReportTrial, context: TrialDetailContext) => {
  if (isPlanAuth(entry)) {
    return 'Not applicable (plan)';
  }
  const usage = context.retainedUsage ?? taskStep(entry)?.usage;
  const cost = usage?.cost_usd;
  return cost != null && !unpriced(cost, usage) ? `$${cost.toFixed(4)}` : 'Not measured';
};

const taskTime = (entry: ReportTrial) => {
  const seconds = taskStep(entry)?.duration_seconds;
  return seconds == null ? 'Unavailable' : `${seconds.toFixed(1)} s`;
};

const resultIcon = (entry: ReportTrial) =>
  icon(entry.result === 'passed' ? 'Check' : entry.result === 'failed' ? 'X' : 'Question');

const renderMetadata = (entry: ReportTrial, context: TrialDetailContext) => {
  const { trial } = entry;
  const menuId = `${trial.trial_id}-attempts`;
  const attempts = context.attempts ?? [entry];
  return `<div class="attempt-metadata">
      <div class="harness-identity">${context.harnessLogo}<div><span>Harness</span><p>${harnessNames[entry.coding_agent.kind]}${trial.observed_coding_agent_version ? ` ${html(trial.observed_coding_agent_version)}` : ''}</p></div></div>
      <div><span>Model</span><p class="mono">${html(entry.coding_agent.model)}</p></div>
      <div><span>Authentication</span><p>${html(authLabel(entry))}</p></div>
      <div><span>Interface</span><p class="interface-identity">${interfaceIcon(context.interface)}${html(context.candidateName)}</p></div>
      <div><span>Task time</span><p class="mono">${taskTime(entry)}</p></div>
      <div><span>Cost (USD)</span><p class="mono">${html(costLabel(entry, context))}</p></div>
      ${attempts.length > 1 ? `<div class="attempt-picker"><button type="button" data-result="${html(entry.result)}" popovertarget="${html(menuId)}" aria-label="Choose trial, current trial ${html(trial.repetition)}">${resultIcon(entry)} Trial ${html(trial.repetition)} ${icon('CaretDown')}</button>${renderAttemptMenu(attempts, menuId)}</div>` : ''}
    </div>`;
};

const planRerunNote = (entry: ReportTrial) =>
  entry.auth_method === 'claude-plan'
    ? 'Plan executions cannot be rerun from the hosted service. Rerun on a local Malm server with the Claude plan added: <code>malm --profile local eval execute --evaluation &lt;evaluation_id&gt;</code>'
    : 'Plan executions cannot be rerun from the hosted service. No supported rerun path exists for this plan.';

const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;

const renderRerun = (entry: ReportTrial, context: TrialDetailContext) => {
  if (isPlanAuth(entry)) {
    return `<p class="rerun-note">${planRerunNote(entry)}</p>`;
  }
  const rerunTrials = (context.attempts ?? [entry])
    .filter(
      (attempt) => attempt.record_status === 'available' && attempt.trial.status !== 'not_started',
    )
    .map(({ trial: attempt }) => `--trial ${quote(attempt.trial_id)}`);
  if (!rerunTrials.length) {
    return '';
  }
  const rerunCommand = `malm execution rerun --evaluation ${quote(context.evaluationId)} --execution ${quote(entry.trial.execution_id)} ${rerunTrials.join(' ')}`;
  return `<div class="rerun-action">
      <button type="button" data-copy-rerun="${html(rerunCommand)}" title="Copy a command to rerun the saved trials for this scenario and model">Copy cell rerun command</button>
      <span role="status" aria-live="polite"></span>
      <code hidden>${html(rerunCommand)}</code>
    </div>`;
};

const renderFeedback = (directory: string, entry: ReportTrial) => {
  const { trial, grade } = entry;
  const harbor = entry.evidence.harbor;
  const failure =
    'failure' in harbor && harbor.failure
      ? `<p class="notice">${html(harbor.failure.exception_type)}: ${html(harbor.failure.exception_message)}</p>`
      : '';
  const interruption = entry.interruption
    ? `<p class="notice">${html(entry.interruption.code)}: ${html(entry.interruption.message)} ${html(entry.interruption.hint)}</p>`
    : '';
  return `<section data-panel="feedback" role="tabpanel" id="${html(trial.trial_id)}-feedback" aria-labelledby="${html(trial.trial_id)}-feedback-tab" tabindex="0">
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
        </section>`;
};

export const renderTrialDetails = (
  directory: string,
  entry: ReportTrial,
  context: TrialDetailContext,
): string => {
  const { trial } = entry;
  const title = entry.scenario.id.replaceAll(/[-_]+/gu, ' ');
  return `<section class="trial-detail" data-attempt="${html(trial.trial_id)}">
    <div class="task-identity"><p class="candidate-name">${html(context.candidateName)}</p>
    <h2>${html(title.charAt(0).toUpperCase() + title.slice(1))}</h2>
    <div class="task-prompt markdown">${renderMarkdown(entry.scenario.prompt)}</div></div>
    ${renderMetadata(entry, context)}
    ${renderRerun(entry, context)}
    <div class="detail-columns">${renderTrialSummary(entry, context.retainedUsage)}
      <div class="detail-content">
        <div class="detail-tabs" role="tablist" aria-label="Trial evidence">
          <button type="button" role="tab" data-tab="feedback" id="${html(trial.trial_id)}-feedback-tab" aria-controls="${html(trial.trial_id)}-feedback" aria-selected="true">${icon('ListBullets')} Feedback</button>
          <button type="button" role="tab" data-tab="trace" id="${html(trial.trial_id)}-trace-tab" aria-controls="${html(trial.trial_id)}-trace" aria-selected="false" tabindex="-1">${icon('TreeStructure')} Trace</button>
        </div>
        ${renderFeedback(directory, entry)}
        <section data-panel="trace" role="tabpanel" id="${html(trial.trial_id)}-trace" aria-labelledby="${html(trial.trial_id)}-trace-tab" tabindex="0" hidden>
          ${context.trace}
        </section>
      </div>
    </div>
  </section>`;
};
