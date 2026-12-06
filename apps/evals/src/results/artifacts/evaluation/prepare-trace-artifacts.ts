import { readEvidenceJson } from '../../../evidence/utils/read-evidence-file.ts';
import { readHarborTrajectory } from '../../../evidence/harbor/read-harbor-evidence.ts';
import { resolvePublicRedactionSecrets } from '../../../credentials.ts';
import type { EvaluationResults } from '../../read-results.ts';
import { savedEnvironmentSchema } from '../../html/trace/render-trace.schema.ts';
import { toEvaluationTraceArtifact } from './evaluation-trace.ts';
import { evaluationTraceArtifactSchema, type EvaluationTraceArtifact } from '@malm/eval-contracts';

export const prepareTraceArtifacts = async (
  results: EvaluationResults,
  generatedAt: string,
  suppliedSecrets?: string[],
  retainedTraces?: EvaluationTraceArtifact[],
  complete = false,
) => {
  const [execution] = results.executions;
  if (!execution) {
    return [];
  }
  if (retainedTraces) {
    const seen = new Set<string>();
    return retainedTraces.map((value) => {
      const trace = evaluationTraceArtifactSchema.parse(value);
      const trial = execution.trials.find(
        (entry) => entry.trial.trial_id === trace.trial_id,
      )?.trial;
      if (
        seen.has(trace.trial_id) ||
        trace.evaluation_id !== results.evaluation_id ||
        trace.execution_id !== execution.execution_id ||
        !trial ||
        trace.attempt !== trial.attempt ||
        trace.scenario_id !== trial.scenario_id
      ) {
        throw new Error('Retained trace differs from the pinned report selection.');
      }
      seen.add(trace.trial_id);
      const filename = `${trace.trial_id}.json`;
      return { filename, path: `traces/${filename}`, trace };
    });
  }
  const savedExecution = await readEvidenceJson(
    execution.directory,
    'execution.json',
    savedEnvironmentSchema,
    false,
  );
  let secrets: string[];
  if (suppliedSecrets !== undefined) {
    secrets = suppliedSecrets;
  } else if (savedExecution.status === 'available') {
    secrets = await resolvePublicRedactionSecrets(savedExecution.data.config);
  } else {
    return [];
  }
  const traces = await Promise.all(
    execution.trials.map(async (entry) => {
      const harbor = entry.evidence.harbor;
      if (!('task_history' in harbor) || harbor.task_history.status !== 'available') {
        return null;
      }
      const source = await readHarborTrajectory(
        execution.directory,
        harbor.task_history.path,
        entry.trial.status === 'running',
      );
      if (source.status !== 'available') {
        return null;
      }
      const filename = `${entry.trial.trial_id}.json`;
      return {
        filename,
        path: `traces/${filename}`,
        trace: toEvaluationTraceArtifact(source.data, {
          generatedAt,
          evaluationId: results.evaluation_id,
          executionId: execution.execution_id,
          trialId: entry.trial.trial_id,
          attempt: entry.trial.attempt,
          scenarioId: entry.trial.scenario_id,
          secrets,
          workingDirectory: execution.runtime.working_directory,
          complete,
        }),
      };
    }),
  );
  return traces.filter((trace) => trace !== null);
};
