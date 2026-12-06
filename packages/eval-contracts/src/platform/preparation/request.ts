import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { z } from 'zod';
import type { EvalConfig } from '../../config/eval-config.schema.ts';
import type { controllerActionClaimSchema } from '../controller/action.schema.ts';
import type { preparationOptionsSchema } from './owner.schema.ts';
import { workerPreparationRequestSchema } from './owner.schema.ts';

export const preparationOptionsFromRequest = (
  request: z.infer<typeof workerPreparationRequestSchema>,
): z.infer<typeof preparationOptionsSchema> => ({
  directory: request.preparation_directory,
  resources: request.resources,
  owner: {
    org_id: request.org_id,
    evaluation_id: request.evaluation_id,
    execution_id: request.execution_id,
    request_id: request.request_id,
    owner_epoch: request.owner_epoch,
    config_sha256: canonicalJson(toJsonValue(request.config)).hash,
    input_sha256: request.input_sha256,
  },
});

export const controllerPreparationRequest = (
  scope: z.infer<typeof controllerActionClaimSchema>,
  config: EvalConfig,
  inputSha256: string,
  resources: z.infer<typeof preparationOptionsSchema>['resources'],
) => {
  const root = `/var/lib/malm/work/orgs/${scope.org_id}/evaluations/${scope.evaluation_id}/executions/${scope.execution_id}`;
  return workerPreparationRequestSchema.parse({
    org_id: scope.org_id,
    evaluation_id: scope.evaluation_id,
    execution_id: scope.execution_id,
    request_id: scope.request_id,
    owner_epoch: scope.action_revision,
    input_directory: `${root}/inputs`,
    preparation_directory: `${root}/supervisor/preparations/${String(scope.action_revision)}-${scope.request_id}`,
    input_sha256: inputSha256,
    config,
    resources,
    image_export: 'oci_v1',
  });
};
