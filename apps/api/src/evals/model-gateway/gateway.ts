import type { Database } from '../../database/connection.ts';
import type { Readable } from 'node:stream';
import type { z } from 'zod';
import { modelConfigSchema } from '@malm/eval-contracts';
import type { modelOperationSchema } from '@malm/eval-contracts';
import type { OperationTelemetry } from '@malm/contracts';
import { validateModelDestinations } from './protocols/destinations.ts';
import type { GatewayContext } from './gateway-context.ts';
import { forwardGrant, issueGrant } from './grant-forward.ts';
import { forwardPlanCall, type PlanCredential } from './plan-forward.ts';

export type { PlanCredential } from './plan-forward.ts';
export { ModelError } from './limits.ts';

export const createModelGateway = (
  pool: Database,
  input: z.input<typeof modelConfigSchema>,
  options: {
    observations?: OperationTelemetry | undefined;
    controllerPool?: Database | undefined;
  } = {},
) => {
  const config = modelConfigSchema.parse(input);
  validateModelDestinations(config);
  const context: GatewayContext = {
    config,
    pool,
    controllerPool: options.controllerPool,
    observations: options.observations,
  };
  const { observations } = context;
  const issue = (value: Parameters<typeof issueGrant>[1]) =>
    observations
      ? observations.run('model.issue', () => issueGrant(context, value))
      : issueGrant(context, value);
  return {
    issue,
    forward: (
      grant: string,
      source: Readable,
      call: {
        signal?: AbortSignal | undefined;
        operation?: z.infer<typeof modelOperationSchema> | undefined;
        anthropic?: { version: string; beta?: string } | undefined;
      } = {},
    ) => forwardGrant(context, source, { ...call, grant }),
    forwardPlan: (
      nonce: string,
      source: Readable,
      call: { credential: PlanCredential; signal?: AbortSignal | undefined },
    ) => forwardPlanCall(context, source, { ...call, nonce }),
    models: Object.freeze(config.providers.flatMap((provider) => provider.allowedModels)),
  };
};
