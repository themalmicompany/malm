import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerRuntimeGroupId } from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';

export const controllerRuntimeLocation = (
  state: string,
  scope: ControllerScope,
  group?: ControllerScope[],
) => {
  const hash = canonicalJson(toJsonValue(scope)).hash;
  if (group && !group.some((member) => canonicalJson(toJsonValue(member)).hash === hash)) {
    throw new Error('Runtime group does not own this attempt.');
  }
  const id = group ? controllerRuntimeGroupId(group) : hash.slice(0, 32);
  return {
    unit: 'malm-kube-' + id,
    directory: group
      ? join(state, 'groups', scope.execution_id, id, 'runtime')
      : join(state, 'runs', scope.execution_id, scope.trial_id, String(scope.attempt), 'runtime'),
  };
};
