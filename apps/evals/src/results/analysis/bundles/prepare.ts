import { readFile } from 'node:fs/promises';
import { isJsonObject, parseJson } from '@malm/contracts';
import { type AnalysisEvidence, type SavedAnalysis } from '@malm/eval-contracts';
import { resolveEvidencePath } from '../../../evidence/utils/read-evidence-file.ts';
import { createDiagnosticRedactor } from '../../../evidence/utils/diagnostic-redactor.ts';
import { analysisHash } from '../settings.ts';
import {
  analysisPacketSchema,
  analysisBundleSchema,
  analysisTraceSchema,
  type AnalysisObservation,
} from '../input/packet.schema.ts';
import { buildAnalysisFacts } from '../input/facts.ts';
import { archiveAnalysisPacket } from '../input/archive.ts';
import { measureAnalysis } from '../input/measurements.ts';
import { redactAnalysisSource, redactAnalysisTrace } from '../redaction.ts';

/** Read immutable exports, retaining their original scores and grading provenance. */
export const prepareBundleAnalysis = async (directories: string[], secrets: string[] = []) => {
  if (!directories.length) {
    throw new Error('Select at least one exported evaluation bundle.');
  }
  const redact = createDiagnosticRedactor(secrets, 'structured');
  const evidence: AnalysisEvidence[] = [];
  const observations: AnalysisObservation[] = [];
  const sources: NonNullable<SavedAnalysis['sources']> = [];
  const artifacts = [];
  const omissions: string[] = [];
  const facts = [];
  const criteria = [];
  for (const [index, directory] of directories.entries()) {
    const bytes = await readFile(await resolveEvidencePath(directory, 'results.json'), 'utf8');
    const raw = parseJson(bytes);
    if (
      !isJsonObject(raw) ||
      typeof raw['schema_version'] !== 'string' ||
      !['0.2.0', '0.3.0', '0.4.0'].includes(raw['schema_version'])
    ) {
      throw new Error('Unsupported exported result schema. Preserve the source bundle.');
    }
    const originalVersion = raw['schema_version'];
    const artifact = analysisBundleSchema.parse(raw);
    const source = redactAnalysisSource(artifact.execution, redact);
    if (sources.some((entry) => entry.execution_id === source.execution_id)) {
      throw new Error('The same source execution was selected twice.');
    }
    artifacts.push(source);
    omissions.push(
      `${source.execution_id}: exported bundle does not contain the original authored requirements; use saved checks and reviews without inventing criteria.`,
    );
    const trials = [];
    for (const trial of source.trials) {
      const trialId = `trial-${analysisHash(`${source.execution_id}/${trial.trial_id}/${String(trial.attempt)}`).slice(0, 32)}`;
      const add = (
        kind: 'check' | 'review' | 'feedback' | 'trace' | 'result',
        locator: string,
        value: string,
      ) => {
        const full = redact(value);
        for (let offset = 0; offset < Math.max(1, full.length); offset += 3800) {
          evidence.push({
            id: `${kind === 'feedback' ? 'agent_reported' : kind === 'trace' ? 'interaction' : 'recorded_result'}-${String(evidence.length + 1)}`,
            trial_id: trialId,
            grade_id: null,
            kind,
            locator: full.length > 3800 ? `${locator}/chars/${String(offset)}` : locator,
            support:
              kind === 'trace'
                ? ('interaction' as const)
                : kind === 'feedback'
                  ? ('agent_reported' as const)
                  : ('recorded_result' as const),
            source_sha256: analysisHash(full),
            excerpt: full.slice(offset, offset + 3800),
            truncated: full.length > 3800,
          });
        }
      };
      add(
        'result',
        'recorded-outcome',
        JSON.stringify({
          result: trial.result,
          execution_status: trial.execution_status,
          grade_status: trial.grade_status,
          review_attribution: [...new Set(trial.reviews.map((review) => review.attribution))],
          note: 'Original exported score, not proof of an interface defect or an independent review.',
        }),
      );
      for (const item of trial.findings) {
        add('check', item.requirement_id, JSON.stringify(item));
      }
      for (const item of trial.reviews) {
        add(
          item.attribution === 'agent_self_review' ? 'feedback' : 'review',
          item.expectation_id,
          JSON.stringify(item),
        );
      }
      for (const kind of ['friction', 'helpful'] as const) {
        trial.feedback?.[kind].forEach((item, number) => {
          add('feedback', `${kind}/${String(number)}`, JSON.stringify(item));
        });
      }
      let trace: AnalysisObservation['trace'] = null;
      if (trial.trace.status === 'available') {
        try {
          trace = redactAnalysisTrace(
            analysisTraceSchema.parse(
              parseJson(
                await readFile(await resolveEvidencePath(directory, trial.trace.path), 'utf8'),
              ),
            ),
            redact,
          );
        } catch {
          omissions.push(`${trialId}: declared trace is missing, unsafe or invalid.`);
        }
        if (
          trace &&
          (trace.execution_id !== source.execution_id ||
            trace.trial_id !== trial.trial_id ||
            trace.attempt !== trial.attempt ||
            trace.scenario_id !== trial.scenario_id ||
            trace.evaluation_id !== artifact.evaluation_id)
        ) {
          throw new Error('A trace identity does not match its bundle manifest.');
        }
      }
      if (!trace || trace.truncated) {
        omissions.push(
          `${trialId}: trace coverage is ${trace ? 'partial' : 'unavailable'}; absence claims are unsupported.`,
        );
      }
      for (const step of trace?.steps ?? []) {
        add('trace', `step/${String(step.step_id)}`, JSON.stringify(step));
      }
      const duration =
        trial.started_at && trial.finished_at
          ? (Date.parse(trial.finished_at) - Date.parse(trial.started_at)) / 1000
          : null;
      observations.push({
        trial_id: trialId,
        source_trial_id: trial.trial_id,
        source_attempt: trial.attempt,
        scenario_id: trial.scenario_id,
        result: trial.result,
        execution_id: source.execution_id,
        run_label: `${source.candidate.name} / ${source.interface} / ${source.execution_id}`,
        duration_seconds:
          duration !== null && duration >= 0 && Number.isFinite(duration) ? duration : null,
        trace,
        evidence_ids: evidence
          .filter((item) => item.trial_id === trialId && item.kind === 'trace')
          .map((item) => item.id),
      });
      trials.push({
        trial_id: trialId,
        execution_id: source.execution_id,
        scenario_id: trial.scenario_id,
        result: trial.result,
      });
      criteria.push({ trial_id: trialId, requirements: [], expectations: [] });
    }
    sources.push({
      execution_id: source.execution_id,
      evaluation_id: artifact.evaluation_id,
      interface: source.interface,
      candidate: `${source.candidate.name} ${source.candidate.version ?? ''}`.trim(),
      source_sha256: analysisHash(
        JSON.stringify({
          manifest_sha256: analysisHash(bytes),
          traces: observations
            .filter((item) => item.execution_id === source.execution_id)
            .map((item) => ({
              trial_id: item.source_trial_id,
              trace_sha256: analysisHash(JSON.stringify(item.trace)),
            })),
        }),
      ),
      grading_policy: `Original scores from export ${originalVersion}; review attribution: ${[...new Set(source.trials.flatMap((trial) => trial.reviews.map((review) => review.attribution)))].join(', ') || 'no reviews'}. Scores were not regraded; policies may differ.`,
    });
    facts.push(
      ...buildAnalysisFacts(trials).map((fact) => ({
        ...fact,
        id: `execution-${String(index)}-${fact.id}`,
        label: `${source.candidate.name} / ${source.interface}: ${fact.label}`,
      })),
    );
  }
  const first = artifacts[0];
  if (!first) {
    throw new Error('No bundle source was prepared.');
  }
  const packet = analysisPacketSchema.parse({
    evaluation_id: 'saved-bundle-analysis',
    execution_id: first.execution_id,
    source_sha256: analysisHash(JSON.stringify({ sources, observations })),
    trial_ids: observations.map((item) => item.trial_id),
    source: first,
    criteria,
    facts,
    evidence,
    observations,
    sources,
    measurements: measureAnalysis(observations),
    omissions,
  });
  const archive = archiveAnalysisPacket(packet);
  const sourceFile = archive.files.find((file) => file.path === 'sources/results.json');
  if (!sourceFile) {
    throw new Error('Missing source archive.');
  }
  sourceFile.text = JSON.stringify(artifacts);
  archive.bytes =
    Buffer.byteLength(archive.text) +
    archive.files.reduce((total, file) => total + Buffer.byteLength(file.text), 0);
  if (archive.bytes > 128 * 1024 * 1024) {
    throw new Error('Frozen archive exceeds 128 MiB. Select fewer explicit source executions.');
  }
  return { packet, ...archive, redact };
};
