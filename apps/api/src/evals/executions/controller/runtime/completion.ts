import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { ControllerScope, TrialLaunchIntent } from '@malm/eval-contracts';
import { optionalControllerFact } from '../state.ts';
import { controllerMemberCompletionSchema } from '../capture/capture.schema.ts';

export const readControllerMemberCompletion = async (
  root: string,
  scope: ControllerScope,
  launch: TrialLaunchIntent,
) => {
  const saved = await optionalControllerFact(
    join(root, 'runtime-member-completed.json'),
    controllerMemberCompletionSchema,
  );
  if (!saved) {
    return null;
  }
  if (
    saved.artifact_sha256 !== launch.artifact_sha256 ||
    launch.pod_name !== 'trial-' + saved.harbor_trial_id.replaceAll('-', '') ||
    saved.result.execution_id !== scope.execution_id ||
    canonicalJson(toJsonValue(saved.scope)).hash !== canonicalJson(toJsonValue(scope)).hash
  ) {
    throw new Error('Saved runtime completion differs from the original launch.');
  }
  return { result: saved.result, sha256: canonicalJson(toJsonValue(saved)).hash };
};
