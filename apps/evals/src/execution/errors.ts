import { redactSecrets, type RuntimeValue } from '@malm/contracts';
import { runErrorSchema, type RunError } from '@malm/eval-contracts';
import { messageOnlyErrorSchema, systemCodeErrorSchema, type EvalStage } from './errors.schema.ts';

export class EvaluationError extends Error {
  readonly detail: RunError;

  constructor(
    detail: RunError,
    readonly originalFailure?: RunError,
    readonly secondaryErrors: RunError[] = [],
    readonly cancelled = false,
  ) {
    super(detail.message);
    this.name = 'EvaluationError';
    this.detail = runErrorSchema.parse(detail);
  }
}

/** The runtime process ran and then exited badly; a launch or lifecycle failure is a different error. */
export class RuntimeExitError extends Error {
  override name = 'RuntimeExitError';
}

export const describeExecutionError = (
  error: RuntimeValue | Error,
  fallback: RunError,
): RunError => {
  if (error instanceof EvaluationError) {
    return error.detail;
  }
  const systemCode =
    error instanceof Error ? systemCodeErrorSchema.safeParse(error).data?.code : undefined;
  const detail =
    error instanceof Error && error.message
      ? redactSecrets(error.message, []).slice(0, 512)
      : undefined;
  return {
    ...fallback,
    ...(systemCode || detail
      ? {
          context: {
            ...fallback.context,
            ...(systemCode ? { system_code: systemCode } : {}),
            ...(detail ? { detail } : {}),
          },
        }
      : {}),
  };
};

export const evalErrors = {
  executionFailed: (
    stage: 'initialization' | 'task-preparation' | 'execution',
    executionId: string,
    directory: string,
  ): RunError => {
    const context = { execution_id: executionId, path: directory };
    const preparationHint =
      'Check input readability, available disk space and write permissions in the reported execution directory. Preserve this partial execution before starting a new execution.';
    switch (stage) {
      case 'initialization':
        return {
          code: 'EVAL_TRIAL_RECORD_WRITE_FAILED',
          stage,
          context,
          message:
            'The execution was created, but its scheduled trial records could not all be saved. The runtime was not started.',
          hint: preparationHint,
        };
      case 'task-preparation':
        return {
          code: 'EVAL_TASK_INPUT_WRITE_FAILED',
          stage,
          context,
          message:
            'Scenario inputs or the runtime configuration could not be prepared. The runtime was not started.',
          hint: preparationHint,
        };
      case 'execution':
        return {
          code: 'EVAL_EXECUTION_FAILED',
          stage,
          context,
          message:
            'The runtime execution could not complete reliably. Saved trial records and evidence contain the available outcomes.',
          hint: 'Inspect the retained runtime result, trial records and logs for the provider or runtime failure. Correct the cause before authorizing a new execution.',
        };
    }
  },
  missingEnvironmentValues: (environmentVariables: string[]): RunError => ({
    code: 'EVAL_ENVIRONMENT_VALUE_MISSING',
    stage: 'readiness',
    message: `Missing required evaluation environment variable${environmentVariables.length === 1 ? '' : 's'}: ${environmentVariables.join(', ')}. No evaluation execution was started.`,
    hint: `Supply ${environmentVariables.join(', ')} through approved organization bindings and operator-managed runtime configuration, then repeat the readiness check. Do not put secret values in eval.json or diagnostic messages.`,
    context: { environment_variables: environmentVariables },
  }),
  runDirectoryCreationFailed: (executionId: string, directory: string): RunError => ({
    code: 'EVAL_RUN_CREATE_FAILED',
    stage: 'initialization',
    message:
      'The execution directory could not be fully created. The runtime was not started and no execution record was saved.',
    hint: 'Check disk space and write permissions at the reported path. Partial directories may remain; preserve them for diagnosis before retrying.',
    context: { execution_id: executionId, path: directory },
  }),
  runRecordCreationFailed: (executionId: string, directory: string): RunError => ({
    code: 'EVAL_RUN_CREATE_FAILED',
    stage: 'initialization',
    message:
      'The initial execution record could not be saved. The runtime was not started; partial execution files may remain.',
    hint: 'Check disk space and write permissions for the execution directory. Preserve any partial files before retrying.',
    context: { execution_id: executionId, path: directory },
  }),
  readinessFailed: (error: RuntimeValue, evaluationDirectory: string): RunError => {
    const messageOnly = messageOnlyErrorSchema.safeParse(error);
    return {
      code: 'EVAL_READINESS_FAILED',
      stage: 'readiness',
      message: messageOnly.success
        ? messageOnly.data.message
        : 'Evaluation prerequisites could not be verified. No execution was created.',
      hint: 'Correct the reported prerequisite, then repeat the evaluation dry run. Check candidate preparation, input readability, environment references and local runtime availability. No trial was started.',
      context: { path: evaluationDirectory },
    };
  },
  cancelled: (stage: EvalStage, executionId: string): RunError => ({
    code: 'EVAL_RUN_CANCELLED',
    stage,
    message: 'Evaluation was cancelled. No further execution stages will be started.',
    hint: 'Inspect retained results and evidence. Start a new execution only when you want to repeat the evaluation.',
    context: { execution_id: executionId },
  }),
  planUsageLimit: (executionId: string): RunError => ({
    code: 'EVAL_PLAN_USAGE_LIMIT',
    stage: 'execution',
    message: 'The ChatGPT plan usage limit stopped the agent before this trial could finish.',
    hint: 'Wait for the plan usage limit to reset, then start a new execution. No separately billed API key was used.',
    context: { execution_id: executionId },
  }),
  planSessionInvalid: (executionId: string): RunError => ({
    code: 'EVAL_PLAN_SESSION_INVALID',
    stage: 'execution',
    message:
      'The stored ChatGPT plan session was revoked or expired, so the agent could not run this trial.',
    hint: 'Reconnect the ChatGPT plan for this profile outside Malm, then start a new execution. Do not switch this execution to a billed API key.',
    context: { execution_id: executionId },
  }),
  planModelUnavailable: (executionId: string): RunError => ({
    code: 'EVAL_PLAN_MODEL_UNAVAILABLE',
    stage: 'execution',
    message:
      'The ChatGPT plan does not offer the model this execution requested, so the agent could not run this trial.',
    hint: 'Choose a model the connected ChatGPT plan offers in eval.json, then start a new execution. A newer Codex release may be needed before it can use a newer plan model.',
    context: { execution_id: executionId },
  }),
  trialOutcomeIncomplete: (executionId: string, directory: string): RunError => ({
    code: 'EVAL_TRIAL_OUTCOME_INCOMPLETE',
    stage: 'finalization',
    message:
      'The runtime exited, but not every scheduled trial has a confirmed successful execution outcome.',
    hint: 'Inspect individual trial failures and finalization errors. Missing records are not proof that a task succeeded.',
    context: { execution_id: executionId, path: directory },
  }),
  finalizationFailed: (executionId: string, directory: string): RunError => ({
    code: 'EVAL_FINALIZATION_FAILED',
    stage: 'finalization',
    message:
      'Trial finalization or grade processing could not finish. Some records may be incomplete.',
    hint: 'Preserve the execution and inspect record integrity, disk space and permissions before recovery.',
    context: { execution_id: executionId, path: directory },
  }),
  executionStatusWriteFailed: (executionId: string, directory: string): RunError => ({
    code: 'EVAL_RUN_STATUS_WRITE_FAILED',
    stage: 'finalization',
    message:
      'Execution stopped, but the final execution status could not be saved. Saved results may still show this execution as running.',
    hint: 'Preserve the execution directory and the reported original failure. Restore disk space or write permissions before recovering records. A saved running status does not prove execution is still active.',
    context: { execution_id: executionId, path: directory },
  }),
  trialFinalizationFailed: (executionId: string, trialId: string, path: string): RunError => ({
    code: 'EVAL_TRIAL_FINALIZATION_FAILED',
    stage: 'finalization',
    message:
      'A scheduled trial record could not be read or finalized. Its saved status may be missing or stale; other trials are still being finalized.',
    hint: 'Preserve the record and evidence. Check disk space, permissions and record integrity. Do not treat an unavailable trial as successful or overwrite a corrupt record.',
    context: { execution_id: executionId, trial_id: trialId, path },
  }),
  harborRuntimeMissing: (path: string): RunError => ({
    code: 'EVAL_HARBOR_RUNTIME_MISSING',
    stage: 'readiness',
    message:
      'The Python executable of the evaluation runtime is missing or inaccessible. No execution was created.',
    hint: 'Restore the local evaluation runtime and check its executable permissions before retrying.',
    context: { path },
  }),
  preparedImageUnavailable: (): RunError => ({
    code: 'EVAL_PREPARED_IMAGE_UNAVAILABLE',
    stage: 'readiness',
    message:
      'Docker could not verify the exact prepared image. Docker may be unavailable or the image may have been deleted. No execution was created.',
    hint: 'Start Docker and retry the readiness check. If the image was deleted, rerun evaluation setup. A newer image with the same tag does not replace this candidate.',
  }),
  modelAdmissionRefused: (reason: string): RunError => ({
    code: 'EVAL_MODEL_ADMISSION_REFUSED',
    stage: 'execution',
    message: reason,
    hint: 'Inspect the refused model admission and the saved execution evidence, correct the cause, then start a new execution.',
  }),
};
