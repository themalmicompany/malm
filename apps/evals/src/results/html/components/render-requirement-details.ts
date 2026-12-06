import type { CheckFinding, EvalRequirement } from '@malm/eval-contracts';
import {
  escapeHtml as html,
  evidenceLink,
  interfaceCallCountObservationSchema,
} from '../state/html-format.ts';
import { icon } from '../icons.ts';
import {
  mcpAttemptsSchema,
  mtestObservationFactsViewSchema,
  mtestObservationReasonViewSchema,
  sequenceObservationSchema,
  noMatchingCallSchema,
  unmatchedCommandsSchema,
} from './render-requirement-details.schema.ts';

const commandText = (command: (string | null)[]): string =>
  command.map((part) => part ?? '<unknown>').join(' ');

const renderExpected = (requirement: EvalRequirement): string => {
  if (requirement.kind === 'mcp' || requirement.kind === 'tool') {
    const items = [
      requirement.expect.success === undefined
        ? 'Expected matching tool call'
        : `Expected ${requirement.expect.success ? 'successful' : 'unsuccessful'} tool call`,
      ...(requirement.match.arguments ?? []).map(
        (field) =>
          `Input ${JSON.stringify(field.path)} matches ${field.kind === 'equals' ? JSON.stringify(field.value) : `${field.requirement_id} ${field.from} ${JSON.stringify(field.from_path)}`}`,
      ),
      ...(requirement.expect.output_contains ?? []).map(
        (text) => `Text output contains ${JSON.stringify(text)}`,
      ),
      ...(requirement.expect.output ? ['Configured JSON output fields match'] : []),
    ];
    return `<code>${html(Array.isArray(requirement.match.tool) ? requirement.match.tool.join(' or ') : requirement.match.tool)}</code><ul>${items.map((item) => `<li>${html(item)}</li>`).join('')}</ul>`;
  }
  if (requirement.kind === 'sequence') {
    return `<p>Successful calls complete in order: <code>${html(requirement.steps.join(' → '))}</code>. Intervening calls and retries are allowed.</p>`;
  }
  if (requirement.kind === 'call-limit') {
    return `<ul><li>At most ${html(requirement.max_calls)} calls to the evaluated interface</li></ul>`;
  }
  if (requirement.kind === 'linear-observation') {
    // Presentation only; the graded allow-list is MTEST_OBSERVATION_ALLOWED_FIELDS in the contract.
    return '<p>Only <code>title</code> and <code>updatedAt</code> may change. Every other observed field must stay unchanged.</p>';
  }
  if (requirement.kind !== 'cli') {
    return html(JSON.stringify(requirement));
  }
  const patterns = requirement.match.any_of
    .map((alternative, index) => {
      const parts = [
        `Command prefix required.${requirement.expect.exit_code === undefined ? '' : ` Exit code ${String(requirement.expect.exit_code)}.`}`,
        ...(alternative.flags ?? []).map((flag) => `flag ${flag}`),
        ...Object.entries(alternative.options ?? {}).map(
          ([option, value]) => `option ${option} ${value}`,
        ),
      ];
      return `<li>${requirement.match.any_of.length > 1 ? `Alternative ${String(index + 1)}: ` : ''}<code>${html(alternative.prefix.join(' '))}</code> ${parts.map((part) => `<span>${html(part)}</span>`).join(' ')}</li>`;
    })
    .join('');
  const expectations = [
    ...(requirement.expect.output_contains?.map(
      (value) => `Output contains ${JSON.stringify(value)}`,
    ) ?? []),
    ...(requirement.expect.output ? ['Configured structured fields match'] : []),
  ];
  return `<ul>${patterns}${expectations.map((item) => `<li>${html(item)}</li>`).join('')}</ul>`;
};

const renderObservation = (requirement: EvalRequirement, finding: CheckFinding): string => {
  // The MTEST view is selected by the requirement kind, never by observation shape, so no
  // existing finding can be reinterpreted by these schemas.
  if (requirement.kind === 'linear-observation') {
    const observation = mtestObservationFactsViewSchema.safeParse(finding.observation);
    if (observation.success) {
      return `<p>Observed issue <code>${html(observation.data.issue_id)}</code>. ${observation.data.changed.length ? `Changed protected fields: ${observation.data.changed.map((field) => `<code>${html(field)}</code>`).join(', ')}.` : 'No protected field changed.'}</p>`;
    }
    const ungradable = mtestObservationReasonViewSchema.safeParse(finding.observation);
    if (ungradable.success) {
      return `<p>Observation reason: <code>${html(ungradable.data.reason)}</code></p>`;
    }
    return '';
  }
  const sequence = sequenceObservationSchema.safeParse(finding.observation);
  if (sequence.success) {
    return `<p>Expected: <code>${html(sequence.data.steps.join(' → '))}</code></p><p>Proven calls: ${sequence.data.matched_calls.map((call) => `<code>${html(call.requirement_id)}: ${html(call.call_id)}</code>`).join(' → ') || 'None'}</p>${sequence.data.blocked_step ? `<p>Ordering unresolved at <code>${html(sequence.data.blocked_step)}</code>.</p>` : ''}`;
  }
  const mcp = mcpAttemptsSchema.safeParse(finding.observation);
  if (mcp.success) {
    return mcp.data.attempts
      .map(
        (attempt) =>
          `<p><strong>${html(attempt.observation.tool)}</strong> <span>${html(attempt.verdict)}</span></p><pre>${html(JSON.stringify(attempt.observation.arguments, null, 2))}</pre><p>${html(attempt.explanation)}</p>`,
      )
      .join('');
  }
  const parsed = unmatchedCommandsSchema.safeParse(finding.observation);
  if (!parsed.success || parsed.data.observed_commands.length === 0) {
    return '';
  }
  return parsed.data.observed_commands
    .map(
      (candidate) => `<div class="observed-command">
        <code>${html(commandText(candidate.command))}</code>
        <ul>${candidate.differences.map((difference) => `<li>${html(difference.explanation)}</li>`).join('')}</ul>
      </div>`,
    )
    .join('');
};

const renderReferences = (directory: string, finding: CheckFinding): string =>
  finding.evidence
    .map(
      (reference) =>
        `<li>${evidenceLink(directory, reference.path)}${reference.line ? ` <span>line ${html(reference.line)}</span>` : ''}${reference.pointer ? ` <span>${html(reference.pointer)}</span>` : ''}</li>`,
    )
    .join('');

export const hasNoMatchingCall = (finding: CheckFinding): boolean =>
  finding.verdict === 'fail' && noMatchingCallSchema.safeParse(finding.observation).success;

export const renderCheckDetails = (
  requirements: EvalRequirement[],
  findings: CheckFinding[],
): string => {
  if (!requirements.length) {
    return '<p>No configured checks. This does not establish a passing result.</p>';
  }
  return requirements
    .map((requirement) => {
      const finding = findings.find((item) => item.requirement_id === requirement.id);
      const verdict = finding?.verdict ?? 'ungraded';
      const verdictClass = verdict === 'pass' ? 'pass' : verdict === 'fail' ? 'fail' : 'issue';
      const label =
        requirement.kind === 'sequence'
          ? (requirement.description ?? requirement.id.replaceAll(/[-_]+/gu, ' '))
          : requirement.kind === 'call-limit'
            ? 'Interface call budget'
            : requirement.kind === 'linear-observation'
              ? (requirement.description ?? 'Linear observation')
              : requirement.kind === 'mcp' || requirement.kind === 'tool'
                ? Array.isArray(requirement.match.tool)
                  ? requirement.match.tool.join(' or ')
                  : requirement.match.tool
                : requirement.id.replaceAll(/[-_]+/gu, ' ');
      const parsedCount = interfaceCallCountObservationSchema.safeParse(finding?.observation);
      const count =
        requirement.kind === 'call-limit' && parsedCount.success ? parsedCount.data : null;
      const budget =
        count?.coverage === 'complete' && requirement.kind === 'call-limit'
          ? `${String(count.confirmed_calls)}/${String(requirement.max_calls)} calls`
          : null;
      const status =
        finding &&
        (requirement.kind === 'mcp' || requirement.kind === 'tool' || requirement.kind === 'cli') &&
        hasNoMatchingCall(finding)
          ? 'No matching call'
          : verdict === 'pass'
            ? 'Passed'
            : verdict === 'fail'
              ? 'Failed'
              : verdict === 'ungraded'
                ? 'Not graded'
                : verdict === 'error'
                  ? 'Error'
                  : 'Ungradable';
      return `<div class="requirement-row"><span class="${verdictClass}" aria-label="${status}">${icon(verdict === 'pass' ? 'Check' : verdict === 'fail' ? 'X' : 'Question')}</span><div><span class="requirement-name" title="${html(requirement.description ?? label)}">${html(label.charAt(0).toUpperCase() + label.slice(1))}${budget ? ` <code>${budget}</code>` : ''}</span>
        ${budget ? '' : `<div class="requirement-expected">${renderExpected(requirement)}</div>`}
        ${budget && verdict === 'pass' ? '' : `<p class="${verdictClass}" title="${html(finding?.explanation ?? 'No saved finding.')}">${status}</p>`}${requirement.kind === 'sequence' && finding ? `<p>${html(finding.explanation)}</p>` : ''}</div></div>`;
    })
    .join('');
};

export const renderCheckEvidence = (
  directory: string,
  requirements: EvalRequirement[],
  findings: CheckFinding[],
): string =>
  requirements
    .map((requirement) => {
      const finding = findings.find((item) => item.requirement_id === requirement.id);
      return `<section class="check-evidence"><h4>${html(requirement.description ?? requirement.id)}</h4>
    <p>Original requirement</p><pre>${html(JSON.stringify(requirement, null, 2))}</pre>
    ${finding ? `<p>${html(finding.explanation)}</p>${renderObservation(requirement, finding)}<p>Saved observation</p><pre>${html(JSON.stringify(finding.observation, null, 2))}</pre><ul>${renderReferences(directory, finding)}</ul>` : '<p>No saved finding.</p>'}</section>`;
    })
    .join('');
