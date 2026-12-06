import { readHarborTrajectory } from '../../../evidence/harbor/read-harbor-evidence.ts';
import type { HarborTrajectory } from '../../../evidence/harbor/schemas/trajectory.schema.ts';
import { readEvidenceJson } from '../../../evidence/utils/read-evidence-file.ts';
import { resolvePublicRedactionSecrets } from '../../../credentials.ts';
import { escapeHtml as html, type ReportTrial } from '../state/html-format.ts';
import type { RuntimeValue } from '@malm/contracts';
import { renderMarkdown } from '../render-markdown.ts';
import { isoDateTimeSchema, savedEnvironmentSchema } from './render-trace.schema.ts';
import { createTraceValueRedactor } from '../../trace/redact-trace-value.ts';

const validTime = (value: string | undefined): string | null =>
  isoDateTimeSchema.safeParse(value).data ?? null;

const recordedDate = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});
const recordedTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
  hourCycle: 'h23',
});

export const renderRecordedTrace = (
  trajectory: HarborTrajectory,
  secrets: string[] = [],
  harnessLogo = '',
  workingDirectory?: string,
): string => {
  const redact = createTraceValueRedactor(secrets);
  let remaining = 500000;
  const text = (value: RuntimeValue, markdown = false): string => {
    const safe = redact(value);
    const limit = Math.min(remaining, 16000);
    remaining -= Math.min(safe.length, limit);
    const content = safe.slice(0, limit) + (safe.length > limit ? '\n[Display truncated]' : '');
    return markdown ? renderMarkdown(content) : html(content);
  };
  const visibleSteps = trajectory.steps.slice(0, 200);
  const callIds = new Set(
    visibleSteps.flatMap((step) =>
      (step.tool_calls ?? []).slice(0, 100).map((call) => call.tool_call_id),
    ),
  );
  const responses = Map.groupBy(
    trajectory.steps.flatMap((step) => step.observation?.results ?? []),
    (result) => result.source_call_id,
  );
  const renderedCalls = new Set<string>();
  const renderResult = (
    result: NonNullable<HarborTrajectory['steps'][number]['observation']>['results'][number],
  ): string =>
    result.content === undefined
      ? '<p>Response body unavailable.</p>'
      : `<pre>${text(result.content)}</pre>`;
  const steps: string[] = [];
  for (const step of visibleSteps) {
    if (remaining <= 0) {
      break;
    }
    const timestamp = validTime(step.timestamp);
    const calls = step.tool_calls ?? [];
    const results = step.observation?.results ?? [];
    const contextLabel = step.source === 'system' ? 'System instructions' : null;
    steps.push(`<article class="trace-step${contextLabel ? ' trace-context' : ''}">
      <header><strong>${step.source === 'agent' ? harnessLogo : ''}${contextLabel ?? text(step.source)}</strong>${timestamp ? ` <time datetime="${html(timestamp)}">${html(recordedTime.format(new Date(timestamp)))} UTC</time>` : ''}</header>
      ${step.message === undefined ? '' : `<div class="trace-message markdown">${text(step.message, true)}</div>`}
      ${calls
        .slice(0, 100)
        .map((call) => {
          const args = call.arguments;
          const fields =
            typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {};
          const recordedLabel = [
            fields['cmd'],
            fields['command'],
            fields['input'],
            fields['description'],
          ].find((value) => typeof value === 'string' && value.trim());
          const label = redact(recordedLabel ?? call.function_name).split('\n')[0] ?? '';
          const outputs = renderedCalls.has(call.tool_call_id)
            ? []
            : (responses.get(call.tool_call_id) ?? []);
          renderedCalls.add(call.tool_call_id);
          return `<section class="trace-call"><h4>${html(label.slice(0, 120))}${label.length > 120 ? '…' : ''}</h4>
          <div class="trace-payload"><span>Input</span><pre>${text(args)}</pre>
          <span>Output</span>${outputs.slice(0, 100).map(renderResult).join('') || `<p>${text(call.tool_call_id)}: response unavailable.</p>`}${outputs.length > 100 ? '<p>Additional results omitted by the display limit.</p>' : ''}</div></section>`;
        })
        .join('')}
      ${results
        .slice(0, 100)
        .filter((result) => !result.source_call_id || !callIds.has(result.source_call_id))
        .map(
          (result) =>
            `<section class="trace-result"><h4>Result for ${text(result.source_call_id ?? 'unidentified call')}</h4>${renderResult(result)}</section>`,
        )
        .join('')}
      ${calls.length > 100 || results.length > 100 ? '<p>Additional calls or results omitted by the display limit.</p>' : ''}
    </article>`);
  }
  const date = trajectory.steps.map((step) => validTime(step.timestamp)).find(Boolean);
  const omittedSteps = steps.length < trajectory.steps.length;
  if (workingDirectory) {
    const firstInteraction = visibleSteps.findIndex((step) => step.source !== 'system');
    steps.splice(
      firstInteraction === -1 ? steps.length : firstInteraction,
      0,
      `<section class="trace-environment"><h4>Environment context</h4><dl><dt>Working directory</dt><dd>${text(workingDirectory)}</dd></dl></section>`,
    );
  }
  return `<section class="recorded-trace">${date ? `<header><p><span>${html(recordedDate.format(new Date(date)))}</span></p></header>` : ''}<div class="trace-viewport">
    ${trajectory.steps.some((step) => step.source === 'system') ? '' : '<section class="trace-step"><h4>System instructions</h4><p>Not retained in this trace.</p></section>'}
    ${steps.join('')}${omittedSteps ? '<p>Additional steps omitted by the display limit.</p>' : ''}
    </div></section>`;
};

export const renderTrace = async (
  directory: string,
  entry: ReportTrial,
  harnessLogo = '',
  workingDirectory?: string,
  suppliedSecrets?: string[],
): Promise<string> => {
  const harbor = entry.evidence.harbor;
  const unavailable = (reason: string) =>
    `<section class="recorded-trace"><p>Trace unavailable: ${html(reason)}</p></section>`;
  if (!('task_history' in harbor)) {
    return unavailable(harbor.reason);
  }
  const [source, execution] = await Promise.all([
    readHarborTrajectory(directory, harbor.task_history.path, entry.trial.status === 'running'),
    readEvidenceJson(directory, 'execution.json', savedEnvironmentSchema, false),
  ]);
  if (source.status !== 'available') {
    return unavailable(`${source.status}: ${source.reason}`);
  }
  let secrets: string[];
  if (suppliedSecrets !== undefined) {
    secrets = suppliedSecrets;
  } else if (execution.status === 'available') {
    secrets = await resolvePublicRedactionSecrets(execution.data.config);
  } else {
    return unavailable(
      'Redaction metadata is unavailable, so the trace cannot be rendered without verified redaction values.',
    );
  }
  return renderRecordedTrace(source.data, secrets, harnessLogo, workingDirectory);
};
