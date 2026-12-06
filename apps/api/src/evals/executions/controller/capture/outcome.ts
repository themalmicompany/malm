import { join } from 'node:path';
import type { Database } from '../../../../database/connection.ts';
import type { ControllerScope } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerLaunchFactSchema } from '../config.schema.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerAttemptDirectory } from '../runtime.ts';
import { recoverControllerAttempt } from '../recovery.ts';
import { readControllerMemberCompletion } from '../runtime/completion.ts';
import { optionalControllerFact, readControllerFact } from '../state.ts';
import {
  controllerOutcomeSchema,
  controllerRuntimeExitSchema,
  runtimeExitConfirms,
} from './capture.schema.ts';

/** A lost launcher exit cannot turn a saved result into confirmed completion. */
export const readCaptureOutcome = async (
  config: ExecutionControllerConfig,
  pool: Database,
  scope: ControllerScope,
) => {
  const root = controllerAttemptDirectory(config, scope);
  const recovered = await optionalControllerFact(
    join(root, 'recovered-outcome.json'),
    controllerOutcomeSchema,
  );
  const outcome =
    recovered ?? (await readControllerFact(join(root, 'outcome.json'), controllerOutcomeSchema));
  if (outcome.member_completion_sha256) {
    const launch = await readControllerFact(
      join(root, 'launch-intent.json'),
      controllerLaunchFactSchema,
    );
    const completion = await readControllerMemberCompletion(root, scope, launch.intent);
    if (
      completion?.sha256 !== outcome.member_completion_sha256 ||
      canonicalJson(toJsonValue(completion.result)).hash !==
        canonicalJson(toJsonValue(outcome.result)).hash
    ) {
      throw new Error('Runtime outcome has no matching member completion receipt.');
    }
    return outcome;
  }
  if (recovered) {
    await recoverControllerAttempt(config, pool, scope);
    return recovered;
  }
  const exited = await optionalControllerFact(
    join(root, 'runtime-exit.json'),
    controllerRuntimeExitSchema,
  );
  if (outcome.result.status === 'unknown' || runtimeExitConfirms(exited, outcome.result.status)) {
    return outcome;
  }
  await recoverControllerAttempt(config, pool, scope);
  return readControllerFact(join(root, 'recovered-outcome.json'), controllerOutcomeSchema);
};
