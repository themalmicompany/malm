import { isAbsolute, relative, resolve } from 'node:path';
import { interfaceCallCountObservationSchema, type ReportTrial } from './html-format.schema.ts';
export { interfaceCallCountObservationSchema } from './html-format.schema.ts';
export type { ReportExecution, ReportTrial } from './html-format.schema.ts';

export const interfaceCallCount = (entry: ReportTrial) => {
  const finding = entry.grade?.checks.findings.find((candidate) =>
    (entry.scenario.requirements ?? []).some(
      (requirement) =>
        requirement.id === candidate.requirement_id && requirement.kind === 'call-limit',
    ),
  );
  const parsed = interfaceCallCountObservationSchema.safeParse(finding?.observation);
  return parsed.success ? parsed.data : null;
};

export const escapeHtml = (value: string | number | boolean | null | undefined): string =>
  String(value ?? 'Unknown')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

export const median = (values: number[]): number | null => {
  if (!values.length) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  if (upper === undefined) {
    return null;
  }
  return sorted.length % 2 ? upper : ((sorted[middle - 1] ?? upper) + upper) / 2;
};

/** Evidence links are local paths inside this execution, never URLs supplied by agent output. */
export const evidenceLink = (directory: string, path: string, label = path): string => {
  const withinExecution = relative(directory, resolve(directory, path));
  if (
    isAbsolute(withinExecution) ||
    withinExecution === '..' ||
    withinExecution.startsWith('../')
  ) {
    return `${escapeHtml(label)} (outside this execution; link omitted)`;
  }
  const href = ['..', ...withinExecution.split('/')].map(encodeURIComponent).join('/');
  return `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
};
