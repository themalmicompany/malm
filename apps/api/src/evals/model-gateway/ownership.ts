import type { Database, Transaction } from '../../database/connection.ts';
import type { z } from 'zod';
import { withControllerModelAttempt } from './controller.ts';
import type {
  authorizedModelScopeSchema as modelScopeSchema,
  modelRowSchema,
} from './gateway.schema.ts';
import { ModelError } from './limits.ts';

export const withModelAttempt = async <T>(
  pool: Database,
  scope: z.infer<typeof modelScopeSchema>,
  work: (client: Transaction, row: z.infer<typeof modelRowSchema>) => Promise<T>,
) => {
  if (!('runtime' in scope)) {
    throw new ModelError('MODEL_SCOPE_INVALID');
  }
  return withControllerModelAttempt(pool, scope, work);
};
