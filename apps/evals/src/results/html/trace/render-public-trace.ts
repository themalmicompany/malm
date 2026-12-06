import type { EvaluationTraceArtifact } from '@malm/eval-contracts';
import { escapeHtml as html } from '../state/html-format.ts';
import { renderMarkdown } from '../render-markdown.ts';

export const renderPublicTrace = (trace: EvaluationTraceArtifact, harnessLogo: string): string => {
  const content = (value: EvaluationTraceArtifact['steps'][number]['message']) =>
    value
      ? `${value.kind === 'markdown' ? renderMarkdown(value.value) : `<pre>${html(value.value)}</pre>`}${value.truncated ? '<p>Saved content is truncated.</p>' : ''}`
      : '<p>Response body unavailable.</p>';
  return `<section class="recorded-trace"><div class="trace-viewport">
    ${trace.steps.some((step) => step.source === 'system') ? '' : '<section class="trace-step"><h4>System instructions</h4><p>Not retained in this trace.</p></section>'}
    ${trace.environment ? `<section class="trace-environment"><h4>Environment context</h4><dl><dt>Working directory</dt><dd>${html(trace.environment.working_directory)}</dd></dl></section>` : ''}
    ${trace.steps
      .map(
        (
          step,
        ) => `<article class="trace-step"><header><strong>${step.source === 'agent' ? harnessLogo : ''}${html(step.source)}</strong>${step.timestamp ? ` <time datetime="${html(step.timestamp)}">${html(step.timestamp)}</time>` : ''}</header>
      ${step.message ? `<div class="trace-message markdown">${content(step.message)}</div>` : ''}
      ${step.tool_calls.map((call) => `<section class="trace-call"><h4>${html(call.label)}</h4><div class="trace-payload"><span>Input</span>${content(call.input)}<span>Output</span>${call.outputs.map((output) => content(output.content)).join('') || '<p>Response unavailable.</p>'}</div></section>`).join('')}
      ${step.outputs.map((output) => `<section class="trace-result"><h4>Result for ${html(output.call_id ?? 'unidentified call')}</h4>${content(output.content)}</section>`).join('')}
    </article>`,
      )
      .join('')}
    ${trace.truncated ? '<p>This saved trace is truncated.</p>' : ''}
  </div></section>`;
};
