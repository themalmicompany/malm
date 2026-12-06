import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { parseJson } from '@malm/contracts';
import {
  gradeSchema,
  type controllerReportInvocationSchema,
  evaluationTraceArtifactSchema,
  judgeEvidenceManifestSchema,
  type EvaluationTraceArtifact,
} from '@malm/eval-contracts';
import { readResults, type EvaluationResults } from '../read-results.ts';
import { renderHtmlReport } from '../html/render-html-report.ts';
import type { RetainedTaskUsage } from '../html/components/render-trial-summary.ts';
import { prepareTraceArtifacts } from '../artifacts/evaluation/prepare-trace-artifacts.ts';
import { toEvaluationTraceArtifact } from '../artifacts/evaluation/evaluation-trace.ts';
import { harborTrajectorySchema } from '../../evidence/harbor/schemas/trajectory.schema.ts';
import { summarizeScenarioResults } from '../../grading/shared/summarize-scenario-results.ts';
import { buildAnalysisTakeaway } from '../analysis/input/facts.ts';

import { retainedCheckpointSchema, metricsSchema } from './interactive-report.schema.ts';

/** Render only from the controller's staged, hash-verified evidence. */
export const renderInteractiveControllerReport = async (
  directory: string,
  summary: z.infer<typeof controllerReportInvocationSchema>['summary'],
) => {
  const read = async (path: string) => parseJson(await readFile(path, 'utf8'));
  const root = join(directory, 'evidence');
  const ordinals = (await readdir(root)).sort((a, b) => Number(a) - Number(b));
  const traces: EvaluationTraceArtifact[] = [];
  const generatedAt = new Date().toISOString();
  const usage = new Map<string, RetainedTaskUsage>();
  const trials: EvaluationResults['executions'][number]['trials'] = [];
  let results: EvaluationResults | undefined;
  for (const ordinal of ordinals) {
    const trialDirectory = join(root, ordinal);
    const checkpoint = retainedCheckpointSchema.parse(
      await read(join(trialDirectory, 'checkpoint.json')),
    );
    const native = 'source' in checkpoint ? checkpoint.source : checkpoint;
    const attempt = 'source' in checkpoint ? checkpoint.attempt : checkpoint.attempts[0];
    if (
      !attempt ||
      !native.redaction_checked ||
      native.org_id !== summary.org_id ||
      native.evaluation_id !== summary.evaluation_id ||
      native.execution_id !== summary.execution_id ||
      native.config_sha256 !== summary.config_sha256
    ) {
      throw new Error('Report evidence differs from the frozen execution.');
    }
    const grade = attempt.grade
      ? gradeSchema.parse(await read(join(trialDirectory, attempt.grade)))
      : null;
    const view = await readResults(
      summary.evaluation_id,
      { execution_id: summary.execution_id },
      trialDirectory,
      [
        {
          trial_id: attempt.trial_id,
          attempt: attempt.attempt,
          grade_id: grade?.grade_id ?? null,
          ...(attempt.judge_state ? { judge_state: attempt.judge_state } : {}),
        },
      ],
    );
    const execution = view.executions[0];
    const entry = execution?.trials[0];
    if (execution?.trials.length !== 1 || entry?.trial.trial_id !== attempt.trial_id) {
      throw new Error('Report evidence differs from its selected trial.');
    }
    results ??= view;
    trials.push(entry);
    if ((await readdir(trialDirectory)).includes('judge-failed')) {
      entry.judging.status = 'error';
      entry.judging.message = 'Independent review failed before a new grade could be saved.';
    }
    const traceFile = checkpoint.files.find(
      (file) =>
        file.path.startsWith('results/revisions/') &&
        file.path.endsWith(`/traces/${attempt.trial_id}.json`),
    );
    if (traceFile) {
      traces.push(
        evaluationTraceArtifactSchema.parse(await read(join(trialDirectory, traceFile.path))),
      );
    }
    const evidence = entry.grade?.basis?.evidence;
    if (
      !evidence ||
      !checkpoint.files.some((file) => file.path === `${evidence.path}/manifest.json`)
    ) {
      continue;
    }
    const manifest = judgeEvidenceManifestSchema.parse(
      await read(join(trialDirectory, evidence.path, 'manifest.json')),
    );
    const source = manifest.sources.find(
      (file) =>
        file.status === 'available' &&
        file.role === 'trajectory' &&
        file.original.path.endsWith('/steps/task/agent/trajectory.json'),
    );
    if (source?.status !== 'available') {
      continue;
    }
    const path = `${evidence.path}/${source.path}`;
    if (!checkpoint.files.some((file) => file.path === path && file.sha256 === source.sha256)) {
      continue;
    }
    const trajectory = await read(join(trialDirectory, path));
    if (!traceFile) {
      const parsed = harborTrajectorySchema.safeParse(trajectory);
      if (parsed.success) {
        traces.push(
          toEvaluationTraceArtifact(parsed.data, {
            generatedAt,
            evaluationId: summary.evaluation_id,
            executionId: summary.execution_id,
            trialId: attempt.trial_id,
            attempt: attempt.attempt,
            scenarioId: entry.scenario.id,
            secrets: [],
            workingDirectory: execution.runtime.working_directory,
          }),
        );
      }
    }
    const metrics = metricsSchema.safeParse(trajectory).data?.final_metrics;
    if (metrics) {
      usage.set(attempt.trial_id, {
        input_tokens: metrics.total_prompt_tokens,
        cache_tokens: metrics.total_cached_tokens ?? null,
        output_tokens: metrics.total_completion_tokens,
        cost_usd: metrics.total_cost_usd ?? null,
      });
    }
  }
  const execution = results?.executions[0];
  if (
    !results ||
    !execution ||
    trials.length !== summary.progress.total ||
    summary.status === 'unknown'
  ) {
    throw new Error('The interactive report needs the complete trial selection.');
  }
  const outcomes = trials.map(({ trial, result }) => ({ ...trial, result }));
  execution.status = summary.status;
  execution.trials = trials;
  execution.summary = summarizeScenarioResults(outcomes);
  execution.takeaway = buildAnalysisTakeaway(outcomes);
  execution.agents.forEach((agent, index) => {
    agent.summary = summarizeScenarioResults(
      outcomes.filter((trial) => trial.coding_agent_index === index),
    );
  });
  const artifacts = await prepareTraceArtifacts(results, generatedAt, [], traces);
  return renderHtmlReport(results, generatedAt, {
    secrets: [],
    retainedTraces: artifacts.map((entry) => entry.trace),
    retainedUsage: usage,
  });
};
