import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { savedAnalysisSchema, type EvalAgent, type SavedAnalysis } from '@malm/eval-contracts';
import type { prepareBundleAnalysis } from './prepare.ts';
import type { AnalysisOptions } from '../analyze.schema.ts';
import { loadAnalystSettings, analysisHash } from '../settings.ts';
import { finalizeAnalysis } from '../input/validate.ts';
import { validateMeasurementReferences } from '../input/measurements.ts';
import { saveAnalysisRecord, writeAnalysisFile } from '../storage.ts';
import { executeReview } from '../../../execution/review/execute-review.ts';
import { prepareReviewRuntime } from '../../../execution/review/runtime/prepare-runtime.ts';
import { renderBundleAnalysis } from './report.ts';

export const bundleEvidenceFiles = (
  prepared: Awaited<ReturnType<typeof prepareBundleAnalysis>>,
) => {
  const files = [{ path: 'packet.json', text: prepared.text }, ...prepared.files];
  return [
    ...files,
    {
      path: 'manifest.json',
      text: JSON.stringify({
        sources: files.map((file) => ({
          status: 'available',
          path: file.path,
          bytes: Buffer.byteLength(file.text),
          sha256: analysisHash(file.text),
        })),
      }),
    },
  ];
};

/** One isolated reviewer over frozen exports. The source executions and their grades are never written. */
export const analyzeBundleEvidence = async (
  prepared: Awaited<ReturnType<typeof prepareBundleAnalysis>>,
  reviewer: EvalAgent,
  credential: string,
  outputDirectory: string,
  options: AnalysisOptions = {},
) => {
  // A new destination cannot overwrite an existing report or bypass a prior recovery state.
  await mkdir(dirname(outputDirectory), { recursive: true, mode: 0o700 });
  await mkdir(outputDirectory, { mode: 0o700 });
  const settings = loadAnalystSettings(reviewer, reviewer.kind === 'codex' ? 'high' : null);
  let record: SavedAnalysis = {
    analysis_id: options.analysisId ?? randomUUID(),
    generated_at: new Date().toISOString(),
    source_sha256: prepared.packet.source_sha256,
    settings_sha256: settings.sha256,
    reviewer: {
      coding_agent: reviewer.kind,
      model: reviewer.model,
      reasoning_effort: reviewer.kind === 'codex' ? 'high' : null,
    },
    status: 'running',
    message: null,
    usage: {},
    facts: prepared.packet.facts,
    evidence: [],
    measurements: prepared.packet.measurements,
    sources: prepared.packet.sources,
    output: null,
  };
  const started = performance.now();
  const directory = join(outputDirectory, 'analysis', record.analysis_id);
  await mkdir(join(directory, 'evidence'), { recursive: true, mode: 0o700 });
  for (const file of bundleEvidenceFiles(prepared)) {
    const path = join(directory, 'evidence', file.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeAnalysisFile(path, file.text);
  }
  await writeAnalysisFile(join(directory, 'prompt.md'), settings.prompt);
  await writeAnalysisFile(join(directory, 'schema.json'), JSON.stringify(settings.schema));
  await saveAnalysisRecord(outputDirectory, record);
  let unsafe = false;
  try {
    options.signal?.throwIfAborted();
    const runtime = await (options.prepareRuntime ?? prepareReviewRuntime)(
      reviewer,
      options.signal,
    );
    await writeAnalysisFile(join(directory, 'runtime.json'), JSON.stringify(runtime));
    const response = await (options.execute ?? executeReview)({
      runtime,
      reviewer,
      credential,
      snapshot: join(directory, 'evidence'),
      prompt: settings.prompt,
      schema: settings.schema,
      reasoningEffort: record.reviewer.reasoning_effort ?? null,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    unsafe = response.retryable === false;
    await writeAnalysisFile(join(directory, 'response.txt'), prepared.redact(response.output));
    await writeAnalysisFile(
      join(directory, 'reviewer.log'),
      prepared.redact(JSON.stringify({ logs: response.logs, error: response.error })),
    );
    record.usage = savedAnalysisSchema.shape.usage.parse(
      parseJson(prepared.redact(JSON.stringify(response.usage))),
    );
    if (unsafe) {
      record.status = 'recovery_required';
      record.message =
        'Reviewer termination or credential recovery is unconfirmed. Preserve the private attempt before retrying.';
    } else if (response.status !== 'completed' || options.signal?.aborted) {
      record.status =
        response.status === 'cancelled' || options.signal?.aborted ? 'cancelled' : 'error';
      record.message = 'The analyst did not finish. Inspect private attempt diagnostics.';
    } else {
      if (Buffer.byteLength(response.output) > 1024 * 1024) {
        throw new Error('Analyst output exceeds 1 MiB.');
      }
      const finalized = finalizeAnalysis(
        parseJson(prepared.redact(response.output)),
        prepared.packet,
      );
      const output = finalized.output;
      const measurements = validateMeasurementReferences(output, prepared.packet.observations);
      const cited = new Set(output.findings.flatMap((finding) => finding.evidence_ids));
      record = {
        ...record,
        status: 'completed',
        output,
        facts: finalized.facts,
        measurements,
        evidence: prepared.packet.evidence.filter((item) => cited.has(item.id)),
      };
    }
  } catch (error) {
    record.status = unsafe ? 'recovery_required' : options.signal?.aborted ? 'cancelled' : 'error';
    record.message =
      'Analysis failed. Inspect private attempt diagnostics; no source grades changed.';
    await writeAnalysisFile(
      join(directory, 'error.txt'),
      prepared.redact(error instanceof Error ? error.message : 'Analysis failed.'),
    );
  }
  record.finished_at = new Date().toISOString();
  record.duration_seconds = (performance.now() - started) / 1000;
  await saveAnalysisRecord(outputDirectory, record);
  if (!unsafe) {
    await writeAnalysisFile(
      join(outputDirectory, 'analysis.json'),
      JSON.stringify(record, null, 2),
    );
    await writeAnalysisFile(
      join(outputDirectory, 'report.html'),
      await renderBundleAnalysis(record, options.executionSummary),
    );
  }
  return {
    analysis_id: record.analysis_id,
    status: record.status,
    output_directory: outputDirectory,
    recovery_required: unsafe,
  };
};
