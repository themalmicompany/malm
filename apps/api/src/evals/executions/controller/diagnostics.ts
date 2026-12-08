import { lstat, mkdir, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ApiError, redactSecrets, sha256 } from '@malm/contracts';
import { controllerFailureCauseSchema } from '@malm/eval-contracts';
import type { ControllerScope, controllerActionClaimSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { ExecutionControllerConfig } from './config.schema.ts';
import {
  controllerErrorCodeSchema,
  controllerErrorMessageSchema,
} from './launch-failure.schema.ts';
import { saveControllerFact } from './state.ts';

// Operational diagnostics only: 32 receipts / 4 MiB. Native evidence is never rotated.
const recent = new Map<string, { id: string; first: string; last: string; count: number }>();
let pending = Promise.resolve();

const retainDiagnostic = async (
  directory: string,
  id: string,
  fact: Parameters<typeof saveControllerFact>[1],
) => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const files = [];
  for (const name of await readdir(directory)) {
    if (/^controller-[0-9a-f-]{36}\.json(?:\.[0-9a-f-]{36}\.pending)?$/u.test(name)) {
      const path = join(directory, name);
      const info = await lstat(path);
      if (info.isFile()) {
        files.push({ path, bytes: info.size, time: info.mtimeMs });
      }
    }
  }
  files.sort((a, b) => a.time - b.time);
  let bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  // Prune before writing so an already full directory can recover.
  const required = Buffer.byteLength(JSON.stringify(fact)) + 1;
  while (files.length >= 32 || bytes + required > 4 * 1024 ** 2) {
    const oldest = files.shift();
    if (!oldest) {
      break;
    }
    await unlink(oldest.path);
    bytes -= oldest.bytes;
    for (const [key, receipt] of recent) {
      if (oldest.path === join(directory, 'controller-' + receipt.id + '.json')) {
        recent.delete(key);
      }
    }
  }
  await saveControllerFact(join(directory, 'controller-' + id + '.json'), fact);
};

/**
 * A controller failure that already carries its own stable code. The log keeps
 * the code and a safe generic message; the private receipt keeps the cause.
 */
export class ControllerOperationError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ControllerOperationError';
    this.code = code;
  }
}

/** Failures a retry cannot fix; the owning action ends as an error instead of looping. */
export const unrecoverableControllerCodes = [
  'CONTROLLER_RELEASE_MISSING',
  'CONTROLLER_REVIEWER_IMAGE_MISSING',
] as const;

export const isUnrecoverableControllerError = (error: unknown): error is ControllerOperationError =>
  error instanceof ControllerOperationError &&
  unrecoverableControllerCodes.some((code) => code === error.code);

/**
 * A claimed attempt left the runtime phase without a launch grant. The recorder
 * keeps this cause instead of letting recovery release the attempt as an
 * unexplained abandonment. Only the skipped scopes are named.
 */
export class ControllerLaunchSkippedError extends ControllerOperationError {
  readonly scopes: ControllerScope[];

  constructor(scopes: ControllerScope[], message: string) {
    super('CONTROLLER_LAUNCH_SKIPPED', message);
    this.name = 'ControllerLaunchSkippedError';
    this.scopes = scopes;
  }
}

/** Every configured value that must never reach a durable failure message. */
export const controllerSecretValues = (config: ExecutionControllerConfig) =>
  Object.entries(config).flatMap(([key, value]) => {
    // A short value is a flag such as LOCAL_PLAN_SECRETS=1; redacting it would blank every "1".
    if (
      typeof value !== 'string' ||
      value.length < 4 ||
      !/TOKEN|KEY|SECRET|PASSWORD|DATABASE_URL/u.test(key)
    ) {
      return [];
    }
    if (!URL.canParse(value)) {
      return [value];
    }
    const url = new URL(value);
    return [value, url.password, decodeURIComponent(url.password)];
  });

/** Drop control characters so arbitrary driver text cannot forge a log line. */
export const controlStrippedText = (value: string) => value.replace(/\p{Cc}+/gu, ' ').trim();

/** One durable explanation: control-stripped, whitespace-collapsed and bounded. */
const boundedControllerText = (value: string, maximum = 512) =>
  controlStrippedText(value).replace(/\s+/gu, ' ').slice(0, maximum);

const nextStep = (code: string) => {
  if (code.startsWith('CHILD_STAGING') || code.startsWith('CHILD_POD')) {
    return 'Retry the execution; the unverified pod is deleted by UID. If it repeats, inspect the controller diagnostic receipt for this trial.';
  }
  if (code.startsWith('ATTEMPT_')) {
    return 'Restore the attempt prerequisite named by the code (credentials or lease), then retry the execution.';
  }
  if (code.startsWith('EXECUTION_PREPARATION')) {
    return 'Inspect the controller diagnostic receipt for the preparation conflict, then retry the execution.';
  }
  return 'Inspect the controller diagnostic receipt for this trial, fix the named cause, then retry the execution.';
};

/** Keep only a stable code and one bounded, control-stripped explanation. */
export const describeControllerFailure = (
  config: ExecutionControllerConfig,
  error: unknown,
  secretValues: readonly string[] = [],
): z.infer<typeof controllerFailureCauseSchema> => {
  const candidate = controllerErrorCodeSchema.safeParse(error).data?.code;
  const code = error instanceof ApiError ? error.code : (candidate ?? 'CONTROLLER_LAUNCH_FAILED');
  const raw =
    error instanceof Error
      ? error.message
      : (controllerErrorMessageSchema.safeParse(error).data ??
        'The launch failed without an error message.');
  const message = boundedControllerText(
    redactSecrets(raw, [...controllerSecretValues(config), ...secretValues]),
  );
  return controllerFailureCauseSchema.parse({
    code,
    message: message || 'The launch failed without a usable explanation.',
    next: nextStep(code),
  });
};

/** Private details explain failures; logs contain only safe messages and receipt identity. */
export const reportControllerError = async (
  config: ExecutionControllerConfig,
  error: unknown,
  scope?: ControllerScope | (z.infer<typeof controllerActionClaimSchema> & { trial_id?: string }),
  event = scope
    ? 'trial_id' in scope
      ? 'controller_attempt_failed'
      : 'controller_action_failed'
    : 'controller_iteration_failed',
  secretValues: readonly string[] = [],
) => {
  let diagnosticId: string = randomUUID();
  let saved = false;
  const observedAt = new Date().toISOString();
  let repeated: ReturnType<typeof recent.get>;
  // A stable code already belongs to an API error or a controller operation
  // error; only those two kinds put it on the log line and its private receipt.
  const stableCode =
    error instanceof ApiError || error instanceof ControllerOperationError
      ? error.code
      : event === 'controller_metrics_start_failed'
        ? 'CONTROLLER_METRICS_UNAVAILABLE'
        : 'CONTROLLER_OPERATION_FAILED';
  try {
    const secrets = [...controllerSecretValues(config), ...secretValues];
    const causes: string[] = [];
    for (let cause = error; cause instanceof Error && causes.length < 4; cause = cause.cause) {
      causes.push(redactSecrets(cause.stack ?? cause.message, secrets).slice(0, 4096));
    }
    const directory = join(config.CONTROLLER_STATE_DIRECTORY, 'diagnostics');
    const key = sha256(
      Buffer.from(JSON.stringify([directory, config.CONTROLLER_ID, event, scope, causes])),
    );
    const operation = pending.then(async () => {
      repeated = recent.get(key);
      if (repeated) {
        diagnosticId = repeated.id;
        repeated.last = observedAt;
        repeated.count++;
      } else {
        await retainDiagnostic(directory, diagnosticId, {
          diagnostic_id: diagnosticId,
          event,
          observed_at: observedAt,
          controller_id: config.CONTROLLER_ID,
          ...(error instanceof ApiError || error instanceof ControllerOperationError
            ? { code: error.code }
            : {}),
          scope: scope ?? null,
          causes,
        });
        recent.set(key, { id: diagnosticId, first: observedAt, last: observedAt, count: 1 });
        if (recent.size > 32) {
          recent.delete(recent.keys().next().value ?? '');
        }
      }
    });
    pending = operation.catch(() => {});
    await operation;
    saved = true;
  } catch {
    // A full disk or unavailable diagnostic directory must not stop recovery.
  }
  console.error(
    JSON.stringify({
      event,
      code: stableCode,
      message:
        error instanceof ApiError
          ? error.message
          : event === 'controller_metrics_start_failed'
            ? 'Controller metrics could not start; execution coordination continues.'
            : 'Controller operation failed; preserve its scoped state for inspection.',
      hint: saved
        ? 'Ask the operator to inspect the private diagnostic receipt before changing or replaying work.'
        : 'The private diagnostic could not be saved. Check controller state storage and permissions; preserve existing work.',
      diagnostic_id: diagnosticId,
      diagnostic_saved: saved,
      ...(repeated
        ? {
            first_observed_at: repeated.first,
            observed_at: repeated.last,
            occurrences: repeated.count,
          }
        : {}),
      controller_id: config.CONTROLLER_ID,
      ...scope,
    }),
  );
};
