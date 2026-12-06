import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ControllerScope } from '@malm/eval-contracts';
import {
  ControllerOperationError,
  describeControllerFailure,
  reportControllerError,
} from './diagnostics.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import {
  controllerErrorObjectSchema,
  controllerLaunchFailureSchema,
} from './launch-failure.schema.ts';
import { optionalControllerFact, saveControllerFact } from './state.ts';
import { controllerAttemptDirectory } from './runtime.ts';

export const controllerLaunchFailurePath = (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
) => join(controllerAttemptDirectory(config, scope), 'launch-failure.json');

export const readControllerLaunchFailure = (
  config: ExecutionControllerConfig,
  scope: ControllerScope,
) =>
  optionalControllerFact(controllerLaunchFailurePath(config, scope), controllerLaunchFailureSchema);

// The launch job reports one diagnostic; the generic job catch must not repeat it.
const recorded = new WeakSet<object>();

const recordedObject = (error: unknown) => controllerErrorObjectSchema.safeParse(error).data;

export const controllerLaunchFailureRecorded = (error: unknown) => {
  const value = recordedObject(error);
  return value !== undefined && recorded.has(value);
};

/**
 * Persist what ended a launch, then emit its one correlated diagnostic. A
 * controller restart reads the fact back when it proves the attempt unstarted,
 * so the cause survives the process that observed it. Reporting never blocks
 * the release: a failed write still leaves the diagnostic receipt.
 */
export const recordControllerLaunchFailure = async (
  config: ExecutionControllerConfig,
  scopes: ControllerScope[],
  error: unknown,
  secretValues: readonly string[] = [],
) => {
  const scope = scopes[0];
  if (!scope || !(error instanceof Error) || controllerLaunchFailureRecorded(error)) {
    return;
  }
  // A cancellation is not a launch failure; its release has no cause to keep.
  if (error.name === 'AbortError') {
    return;
  }
  recorded.add(error);
  const cause = describeControllerFailure(config, error, secretValues);
  const persisted = new Set<string>();
  for (const member of scopes) {
    try {
      const root = controllerAttemptDirectory(config, member);
      await mkdir(root, { recursive: true, mode: 0o750 });
      const existing = await readControllerLaunchFailure(config, member);
      if (existing) {
        persisted.add(root);
        continue;
      }
      await saveControllerFact(
        controllerLaunchFailurePath(config, member),
        controllerLaunchFailureSchema.parse({
          protocol: 'controller_launch_failure_v1',
          scope: member,
          cause,
          observed_at: new Date().toISOString(),
        }),
      );
      persisted.add(root);
    } catch {
      // The diagnostic below still names the cause; release must not be blocked.
    }
  }
  // A cause that could not reach the primary attempt must not look like a lost
  // controller when recovery releases it without a fact.
  const recordedCause = persisted.has(controllerAttemptDirectory(config, scope))
    ? cause
    : {
        code: 'CONTROLLER_LAUNCH_CAUSE_UNRECORDED',
        message: `The launch failed (${cause.code}) and its cause could not be recorded: ${cause.message}`,
      };
  await reportControllerError(
    config,
    new ControllerOperationError(recordedCause.code, recordedCause.message, { cause: error }),
    scope,
    'controller_attempt_failed',
    secretValues,
  );
};
