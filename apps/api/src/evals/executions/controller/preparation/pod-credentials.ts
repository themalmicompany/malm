import type { z } from 'zod';
import type { workerPreparationRequestSchema } from '@malm/eval-contracts';

export class PreparationPodTargetCredentialsError extends Error {
  readonly code = 'PREPARATION_POD_TARGET_CREDENTIALS_UNSUPPORTED';

  constructor() {
    super(
      'PREPARATION_POD_TARGET_CREDENTIALS_UNSUPPORTED: Preparations with target credentials are not supported until FOUND-279’s follow-up decides how credentials reach run pods.',
    );
    this.name = 'PreparationPodTargetCredentialsError';
  }
}

/**
 * The decrypting side stays in the controller. A non-empty target environment is
 * refused before any pod is created or any exec is attempted.
 */
export const preparationPodRefusesTargetCredentials = (
  request: Pick<z.infer<typeof workerPreparationRequestSchema>, 'environment'>,
) => Boolean(request.environment && Object.keys(request.environment).length > 0);
