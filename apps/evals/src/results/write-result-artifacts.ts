import { v4 as randomUUID } from 'uuid';
import { join } from 'node:path';
import { readResults, type EvaluationResults } from './read-results.ts';
import { renderHtmlReport } from './html/render-html-report.ts';
import { reportHash, reportSourceSignature } from './html/state/report-state.ts';
import { toEvaluationResultsArtifact } from './artifacts/evaluation/evaluation-results.ts';
import { prepareTraceArtifacts } from './artifacts/evaluation/prepare-trace-artifacts.ts';
import { evaluationRoot, readRunRecord } from '../storage/execution-storage.ts';
import { resolvePublicRedactionSecrets } from '../credentials.ts';
import { redactionValuesAvailable } from '../storage/io/redaction.ts';
import type { ResultArtifacts } from './write-result-artifacts.schema.ts';
import { atomicFile as publish, durableDirectory } from '../storage/io/atomic-file.ts';
import { parseJson, resourceIdSchema } from '@malm/contracts';

import {
  evaluationResultsArtifactSchema,
  type EvaluationTraceArtifact,
} from '@malm/eval-contracts';
import { createDiagnosticRedactor } from '../evidence/utils/diagnostic-redactor.ts';
import { escapeHtml } from './html/state/html-format.ts';
import type { ResultRevisionSelection } from './selection/revision.schema.ts';

export type { ResultArtifacts } from './write-result-artifacts.schema.ts';

export const writeResultArtifactsFromResults = async (
  evaluationResults: EvaluationResults,
  generatedAt: string,
  options: {
    pdfAvailable?: boolean;
    secrets?: string[];
    retainedTraces?: EvaluationTraceArtifact[];
    revision?: string;
    promote?: boolean;
  } = {},
): Promise<ResultArtifacts> => {
  const [execution] = evaluationResults.executions;
  if (
    !execution ||
    evaluationResults.executions.length !== 1 ||
    evaluationResults.selection.scenario ||
    evaluationResults.selection.trial
  ) {
    throw new Error('Result artifact generation requires one complete saved execution.');
  }
  const revision = resourceIdSchema.parse(options.revision ?? randomUUID());
  const directory = join(execution.directory, 'results/revisions', revision);
  const reportPath = join(directory, 'report.html');
  const resultsPath = join(directory, 'results.json');
  const tracesPath = join(directory, 'traces');
  let stage = 'rendering saved results';
  try {
    const traces = await prepareTraceArtifacts(
      evaluationResults,
      generatedAt,
      options.secrets,
      options.retainedTraces,
    );
    const artifact = toEvaluationResultsArtifact(
      evaluationResults,
      generatedAt,
      new Map(traces.map((trace) => [trace.trace.trial_id, trace.path])),
    );
    const [renderedHtml, artifactJson] = await Promise.all([
      renderHtmlReport(evaluationResults, generatedAt, {
        ...options,
        ...(options.retainedTraces ? { retainedTraces: traces.map((entry) => entry.trace) } : {}),
      }),
      Promise.resolve(`${JSON.stringify(artifact, null, 2)}\n`),
    ]);
    const safeJson = createDiagnosticRedactor(options.secrets ?? [], 'structured')(artifactJson);
    const json = `${JSON.stringify(evaluationResultsArtifactSchema.parse(parseJson(safeJson)), null, 2)}\n`;
    let html = renderedHtml;
    for (const secret of options.secrets ?? []) {
      if (!secret) {
        continue;
      }
      for (const value of new Set([
        secret,
        escapeHtml(secret),
        escapeHtml(JSON.stringify(secret).slice(1, -1)),
        encodeURIComponent(secret),
      ])) {
        html = html.replaceAll(value, '[REDACTED]');
      }
    }
    stage = 'writing result artifacts';
    await durableDirectory(tracesPath);
    await Promise.all(
      traces.map((trace) =>
        publish(join(tracesPath, trace.filename), `${JSON.stringify(trace.trace, null, 2)}\n`),
      ),
    );
    await publish(reportPath, html);
    await publish(resultsPath, json);
    stage = 'writing the result generation receipt';
    await publish(
      join(directory, 'report-state.json'),
      `${JSON.stringify(
        {
          status: 'available',
          generated_at: generatedAt,
          source_signature: reportSourceSignature(
            execution.status,
            execution.trials,
            execution.analysis,
          ),
          html_sha256: reportHash(html),
          results_sha256: reportHash(json),
        },
        null,
        2,
      )}\n`,
    );
    await publish(
      join(directory, 'manifest.json'),
      `${JSON.stringify(
        {
          revision,
          execution_id: execution.execution_id,
          trials: execution.trials.map((entry) => ({
            trial_id: entry.trial.trial_id,
            attempt: entry.trial.attempt,
            grade_id: entry.grade?.grade_id ?? null,
          })),
          files: [
            { path: 'report.html', sha256: reportHash(html) },
            { path: 'results.json', sha256: reportHash(json) },
            ...traces.map((trace) => ({
              path: trace.path,
              sha256: reportHash(`${JSON.stringify(trace.trace, null, 2)}\n`),
            })),
          ],
        },
        null,
        2,
      )}\n`,
    );
    if (options.promote !== false) {
      await publish(
        join(execution.directory, 'results/current.json'),
        `${JSON.stringify({ revision })}\n`,
        true,
      );
    }
    return {
      report: { status: 'available', path: reportPath, generated_at: generatedAt },
      results: { status: 'available', path: resultsPath, generated_at: generatedAt },
    };
  } catch {
    const message = `Result artifact generation failed while ${stage} for ${execution.execution_id}. Saved execution and grades are unchanged.`;
    const hint = `Check that saved results and installed report assets are readable, and that ${directory} is writable with free disk space. Retry result generation with this evaluation and execution ID; no agent execution is needed.`;
    return {
      report: { status: 'failed', path: reportPath, message, hint },
      results: { status: 'failed', path: resultsPath, message, hint },
    };
  }
};

export const writeResultArtifacts = async (
  evaluationId: string,
  executionId: string,
  options: {
    pdfAvailable?: boolean;
    executionDirectory?: string;
    secrets?: string[];
    revisions?: ResultRevisionSelection;
  } = {},
): Promise<ResultArtifacts> => {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(executionId)) {
    throw new Error('Use the exact saved execution ID when generating result artifacts.');
  }
  let redactionBlocked = false;
  try {
    const results = await readResults(
      evaluationId,
      { execution_id: executionId },
      options.executionDirectory,
      options.revisions,
    );
    const selected = results.executions[0];
    if (!selected) {
      throw new Error('Execution is not available.');
    }
    const record = await readRunRecord(selected.directory);
    const secrets = options.secrets ?? (await resolvePublicRedactionSecrets(record.config));
    if (!redactionValuesAvailable(record, secrets)) {
      redactionBlocked = true;
      throw new Error('Original redaction values are unavailable.');
    }
    return await writeResultArtifactsFromResults(results, new Date().toISOString(), {
      ...options,
      secrets,
    });
  } catch {
    const directory = join(
      options.executionDirectory ?? join(evaluationRoot(evaluationId), 'executions', executionId),
      'results',
    );
    const message = redactionBlocked
      ? 'Public report rendering requires the original redaction values or verified sanitized evidence.'
      : `Result artifact generation failed while reading saved results for ${executionId}. Saved execution and grades are unchanged.`;
    const hint = redactionBlocked
      ? 'Keep private evidence and previous verified reports. Restore matching values privately or use a verified sanitized source before rendering again.'
      : 'Check that the saved execution exists and is readable, then retry result generation; no agent execution is needed.';
    return {
      report: { status: 'failed', path: join(directory, 'report.html'), message, hint },
      results: { status: 'failed', path: join(directory, 'results.json'), message, hint },
    };
  }
};
