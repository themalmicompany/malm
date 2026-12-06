import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readArtifact, readEvidenceJson } from '../../../evidence/utils/read-evidence-file.ts';
import {
  reportPointerSchema,
  savedReportSchema,
  type HtmlReportStatus,
} from './report-state.schema.ts';
import type { IndependentJudgingSummary, EvaluationAnalysis, RunError } from '@malm/eval-contracts';
import type { DebriefEvidence } from '../../../evidence/debrief/read-debrief.ts';

export type { HtmlReportStatus } from './report-state.schema.ts';

export const reportHash = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex');

/** Track all trials, even when results are subsequently filtered to one scenario. */
export const reportSourceSignature = (
  status: string,
  trials: Array<{
    trial: { trial_id: string; attempt: number; status: string };
    grade: { grade_id: string } | null;
    grade_status: string;
    auth_method: string;
    interruption?: RunError | null;
    judging?: IndependentJudgingSummary;
    evidence?: { debrief?: DebriefEvidence | undefined };
  }>,
  analysis?: EvaluationAnalysis,
) =>
  reportHash(
    JSON.stringify({
      presentation_version: 17,
      analysis: analysis ?? null,
      status,
      trials: trials
        .map((entry) => ({
          trial_id: entry.trial.trial_id,
          attempt: entry.trial.attempt,
          status: entry.trial.status,
          auth_method: entry.auth_method,
          interruption: entry.interruption ?? null,
          grade_id: entry.grade?.grade_id ?? null,
          grade_status: entry.grade_status,
          judging: entry.judging ?? null,
          feedback: entry.evidence?.debrief ?? null,
        }))
        .sort((a, b) => a.trial_id.localeCompare(b.trial_id)),
    }),
  );

export const readHtmlReportStatus = async (
  directory: string,
  signature: string,
): Promise<HtmlReportStatus> => {
  const pointer = await readEvidenceJson(
    directory,
    'results/current.json',
    reportPointerSchema,
    false,
  );
  const prefix =
    pointer.status === 'available'
      ? join('results/revisions', pointer.data.revision)
      : 'results/missing';
  const path = join(directory, prefix, 'report.html');
  const metadata = await readEvidenceJson(
    directory,
    join(prefix, 'report-state.json'),
    savedReportSchema,
    false,
  );
  const artifact = await readArtifact(directory, join(prefix, 'report.html'));
  if (metadata.status !== 'available') {
    return {
      status: artifact.status === 'available' ? 'stale' : 'missing',
      path,
      message: 'No readable generation receipt exists for this report.',
      hint: 'Generate the HTML report from the saved execution. No new evaluation is needed.',
    };
  }
  if (metadata.data.status === 'failed') {
    return { ...metadata.data, path };
  }
  if (artifact.status !== 'available') {
    return {
      status: 'missing',
      path,
      message: `Report is ${artifact.reason}.`,
      hint: 'Restore read permissions or regenerate the report from saved results.',
    };
  }
  const json = await readArtifact(directory, join(prefix, 'results.json'));
  const current =
    metadata.data.source_signature === signature &&
    metadata.data.html_sha256 === reportHash(artifact.data) &&
    (!metadata.data.results_sha256 ||
      (json.status === 'available' && metadata.data.results_sha256 === reportHash(json.data)));
  return {
    status: current ? 'available' : 'stale',
    path,
    generated_at: metadata.data.generated_at,
    ...(!current
      ? {
          message: 'Saved results or the HTML file changed after report generation.',
          hint: 'Regenerate the report from saved results before relying on it.',
        }
      : {}),
  };
};
