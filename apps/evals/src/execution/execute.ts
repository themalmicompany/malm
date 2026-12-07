import { controllerComputeTokenPath } from '@malm/eval-contracts';
import { join, relative } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import type {
  EvalConfig,
  RunError,
  TrialRecord,
  taskEnforcementSchema,
  ControllerAgentActivity,
} from '@malm/eval-contracts';
import { prepareExecutionEnvironment } from './assigned/environment.ts';
import {
  finishEvalRun,
  type createEvalRun,
  type EvalRunRecord,
} from '../storage/execution-storage.ts';
import { pinRedactionValues } from '../storage/io/redaction.ts';
import { saveTrialRecord } from '../storage/trial-storage.ts';
import { getExecutionTrials } from './enumerate-trials.ts';
import { writeJobConfig } from './harbor/write-job-config.ts';
import { writeScenarioTasks } from './harbor/write-scenario-tasks.ts';
import { launchHarbor } from './harbor/launch-harbor.ts';
import { readHarborTrajectory } from '../evidence/harbor/read-harbor-evidence.ts';
import { harborEvidenceLayout } from '../evidence/harbor/evidence-layout.ts';
import { gradeSavedTrial } from '../grading/grade-saved-trial.ts';
import { gradeIndependentTrial } from '../grading/independent/grade-independent-trial.ts';
import { writeResultArtifacts, type ResultArtifacts } from '../results/write-result-artifacts.ts';
import { finalizeTrials } from './finalize-trials.ts';
import { selectPlanInterruptionFailure } from './plan-interruption-failure.ts';
import { describeExecutionError, evalErrors, EvaluationError, RuntimeExitError } from './errors.ts';
import type { ExecutionProgress } from './execute.schema.ts';
import { assignedAttempts, executionConcurrency } from './assigned/work.ts';
import { createAutomaticJudgeCoordinator } from '../review/automatic/coordinate-run.ts';
import type { TrialModelCredential } from './assigned/assignment.schema.ts';
import type { z } from 'zod';
import type { KubernetesEnvironment } from './harbor/schemas/harbor-evaluation-job.schema.ts';
import type { JsonValue } from '@malm/contracts';
export type { ExecutionProgress } from './execute.schema.ts';
/** Execute only the scheduled records; keep the full saved execution configuration intact. */
export const executeEvaluation = async (
  evaluationDirectory: string,
  config: EvalConfig,
  execution: Awaited<ReturnType<typeof createEvalRun>>,
  options: {
    signal?: AbortSignal;
    onProgress?: ExecutionProgress;
    environment?: Record<string, string>;
    attempts?: TrialRecord[];
    effectiveConcurrency?: number;
    modelCredentials?: TrialModelCredential[];
    mcpForwardingUrl?: string;
    taskEnforcement?: z.infer<typeof taskEnforcementSchema>;
    kubernetes: KubernetesEnvironment;
    onAgentActivity?: (event: ControllerAgentActivity) => void;
    onTrialStart?: (value: JsonValue) => Promise<JsonValue>;
    onTrialCompleted?: (trial: TrialRecord) => Promise<void>;
  },
): Promise<EvalRunRecord & ResultArtifacts> => {
  let review: ReturnType<typeof createAutomaticJudgeCoordinator> | undefined;
  const concurrency = executionConcurrency(
    config.settings.concurrency,
    options.effectiveConcurrency,
  );
  // Presentation is not allowed to interrupt record finalization.
  const progress = (stage: Parameters<ExecutionProgress>[0]) => {
    try {
      options.onProgress?.(stage);
    } catch {
      /* The caller owns presentation errors. */
    }
  };
  progress('starting');
  const authMethod = execution.record.auth_method ?? 'api-key';
  const candidate = execution.record.candidate;
  let scheduled = getExecutionTrials(execution.record);
  if (options.attempts) {
    scheduled = assignedAttempts(execution.record, options.attempts);
  }
  let status: 'completed' | 'failed' | 'cancelled';
  let stage: 'initialization' | 'task-preparation' | 'execution' = 'initialization';
  let failure: RunError | undefined;
  let harborLaunched = false;
  let runtimeExited = false;
  const graded = new Set<string>();
  let gradeQueue = Promise.resolve();
  let secrets: string[] = [];
  const secondaryErrors: RunError[] = [];
  const checkCancellation = () => {
    if (options.signal?.aborted) {
      throw new EvaluationError(evalErrors.cancelled(stage, execution.record.execution_id));
    }
  };
  try {
    const prepared = await prepareExecutionEnvironment(
      evaluationDirectory,
      config,
      scheduled,
      options.environment,
      options.modelCredentials,
    );
    const { configuredEnvironment, hostEnvironment, environment } = prepared;
    secrets = prepared.secrets;
    await pinRedactionValues(execution.directory, execution.record, secrets);
    // Settle every initializer before finalization can write terminal trial records.
    const writes = await Promise.allSettled(
      scheduled.map((trial) => saveTrialRecord(execution.directory, trial)),
    );
    const rejected = writes.find((result) => result.status === 'rejected');
    if (rejected?.status === 'rejected') {
      throw rejected.reason;
    }
    checkCancellation();
    stage = 'task-preparation';
    progress('writing-job');
    const executionDirectory = join(execution.directory, 'execution', randomUUID());
    const taskDirectories = await writeScenarioTasks({
      directory: executionDirectory,
      evaluationDirectory,
      preparationEvidenceDirectory: join(execution.directory, 'evidence', 'preparation'),
      config,
      candidate,
      directMcp: Boolean(options.kubernetes) && !options.mcpForwardingUrl,
    });
    checkCancellation();
    await writeJobConfig({
      directory: executionDirectory,
      workspaceDirectory: execution.directory,
      attempts: scheduled,
      concurrency,
      ...(options.modelCredentials ? { modelCredentials: options.modelCredentials } : {}),
      ...(options.taskEnforcement ? { taskEnforcement: options.taskEnforcement } : {}),
      kubernetes: options.kubernetes,
      evidenceDirectory: execution.record.harbor_directory,
      executionId: execution.record.execution_id,
      config,
      candidate,
      ...(options.mcpForwardingUrl ? { mcpForwardingUrl: options.mcpForwardingUrl } : {}),
      taskDirectories,
    });
    checkCancellation();
    stage = 'execution';
    progress('running');
    const executionEnvironment = { ...hostEnvironment, ...configuredEnvironment, ...environment };
    review = createAutomaticJudgeCoordinator({
      run: execution,
      concurrency,
      secrets,
      ...(options.onAgentActivity ? { onAgentActivity: options.onAgentActivity } : {}),
      environment: executionEnvironment,
      capture: async (trial: TrialRecord) => {
        // Harbor's task handoff follows its awaited native download.
        if (!trial.harbor_directory) {
          throw new Error('Native task evidence has no acknowledged trial directory.');
        }
        const trajectory = await readHarborTrajectory(
          execution.directory,
          join(
            relative(execution.directory, trial.harbor_directory),
            harborEvidenceLayout.taskTrajectory,
          ),
        );
        if (trajectory.status !== 'available') {
          throw new Error('Native task history was not completely transferred.');
        }
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    harborLaunched = true;
    const computeEnvironment =
      options.kubernetes.kubeconfig === controllerComputeTokenPath
        ? {
            HOME: '/tmp',
            PATH: '/usr/local/bin:/usr/bin:/bin',
            PYTHONDONTWRITEBYTECODE: '1',
            KUBERNETES_SERVICE_HOST: process.env['KUBERNETES_SERVICE_HOST'],
            KUBERNETES_SERVICE_PORT: process.env['KUBERNETES_SERVICE_PORT'],
          }
        : {};
    status = await launchHarbor({
      directory: executionDirectory,
      workspaceDirectory: execution.directory,
      environment: { ...hostEnvironment, ...environment, ...computeEnvironment },
      redactValues: secrets,
      handleRequest: review.handleRequest,
      cancelRequests: review.stop,
      ...(options.onTrialStart ? { onTrialStart: options.onTrialStart } : {}),
      onTrialCompleted: (trial: TrialRecord) => {
        // Harbor emits END after saving native results. Keep completed evidence
        // even if a later trial interrupts the shared runtime.
        gradeQueue = gradeQueue.then(async () => {
          try {
            await gradeIndependentTrial(execution.directory, execution.record, trial);
            graded.add(trial.trial_id);
          } catch {
            // The existing finalization pass retries from the same saved evidence.
            return;
          }
          await options.onTrialCompleted?.(trial);
        });
        return gradeQueue;
      },
      signal: review.signal,
    });
    if (review.failure) {
      throw review.failure;
    }
  } catch (error) {
    runtimeExited = error instanceof RuntimeExitError;
    status = options.signal?.aborted ? 'cancelled' : 'failed';
    const fallback = evalErrors.executionFailed(
      stage,
      execution.record.execution_id,
      execution.directory,
    );
    failure = error instanceof Error ? describeExecutionError(error, fallback) : fallback;
    // A runtime that merely exited badly keeps its reviews running; settle still
    // fails the run if model admissions were left unreleased.
    if (!runtimeExited) {
      review?.stop(new Error(failure.message));
    }
  }
  try {
    execution.record.grading_errors ??= [];
    if (review) {
      execution.record.grading_errors.push(...(await review.settle()));
      status = review.failure ? 'failed' : status;
    }
    const finalized = await finalizeTrials(execution.directory, scheduled, status, harborLaunched);
    secondaryErrors.push(...finalized.errors);
    // The runtime exited badly only after every trial finished and was saved by
    // Harbor itself; the outcome is known, so keep it and leave a warning.
    if (
      status === 'failed' &&
      runtimeExited &&
      !review?.failure &&
      !options.signal?.aborted &&
      finalized.errors.length === 0 &&
      finalized.trials.length > 0 &&
      finalized.trials.every((trial) => trial.status === 'completed')
    ) {
      process.stderr.write(
        'runtime warning: the runtime exited unsuccessfully after every trial completed; trial outcomes were kept.\n',
      );
      status = 'completed';
      failure = undefined;
    }
    if (
      status === 'completed' &&
      (finalized.errors.length || finalized.trials.some((trial) => trial.status !== 'completed'))
    ) {
      status = 'failed';
      failure = evalErrors.trialOutcomeIncomplete(
        execution.record.execution_id,
        execution.directory,
      );
    }
    // A plan interruption replaces only an incomplete-trial failure, never a
    // thrown Harbor/Docker failure.
    const interruption = await selectPlanInterruptionFailure(
      execution.directory,
      authMethod,
      failure,
      finalized.trials,
      Boolean(review?.failure),
    );
    failure = interruption.failure;
    if (interruption.replaced) {
      secondaryErrors.push(interruption.replaced);
    }
    progress('grading');
    execution.record.grading_errors ??= [];
    for (const trial of finalized.trials) {
      if (graded.has(trial.trial_id)) {
        continue;
      }
      try {
        await gradeSavedTrial(execution.directory, trial.trial_id);
      } catch {
        execution.record.grading_errors.push(
          `Grade for ${trial.trial_id} could not be saved. Preserve the evidence, check storage permissions, and retry offline grading after correcting the problem. This is not an interface failure.`,
        );
      }
    }
  } catch (error) {
    const fallback = evalErrors.finalizationFailed(
      execution.record.execution_id,
      execution.directory,
    );
    secondaryErrors.push(
      error instanceof Error ? describeExecutionError(error, fallback) : fallback,
    );
    if (status === 'completed') {
      status = 'failed';
    }
  }
  execution.record.finalization_errors = [
    ...(execution.record.finalization_errors ?? []),
    ...secondaryErrors,
  ];
  let saved: EvalRunRecord;
  try {
    saved = await finishEvalRun(execution.directory, execution.record, {
      status,
      ...(failure ? { failure } : {}),
    });
  } catch (error) {
    const fallback = evalErrors.executionStatusWriteFailed(
      execution.record.execution_id,
      execution.directory,
    );
    throw new EvaluationError(
      error instanceof Error ? describeExecutionError(error, fallback) : fallback,
      failure,
      secondaryErrors,
      status === 'cancelled',
    );
  }
  const artifacts = await writeResultArtifacts(saved.evaluation_id, saved.execution_id, {
    executionDirectory: execution.directory,
    secrets,
  });
  progress(status);
  return { ...saved, ...artifacts };
};
