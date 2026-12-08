import type {
  controllerExecutionActionSchema,
  controllerPreparationRequest,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { readControllerActionWork } from '../actions/ownership.ts';
import type { Database } from '../../../../database/connection.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import type { preparationIssuedSchema } from './preparation.schema.ts';

/** One durable build grant: its fixed inputs and what the controller has observed so far. */
export type PreparationContext = {
  config: ExecutionControllerConfig;
  pool: Database;
  action: z.infer<typeof controllerExecutionActionSchema>;
  /** The sealed release this action is pinned to. */
  runtime: ExecutionControllerConfig;
  directory: string;
  unit: string;
  request: ReturnType<typeof controllerPreparationRequest>;
  issuedValue: z.infer<typeof preparationIssuedSchema>;
  /** Aborts on shutdown or when the lease can no longer be renewed. */
  signal: AbortSignal;
  issued: z.infer<typeof preparationIssuedSchema> | null;
  launched?: { code: number | null; stdout: string; stderr: string };
  /** The controller's own exit observation, retained when a restart loses `launched`. */
  recordedExitCode?: number | null | undefined;
};

/** A grant's inputs before its request exists; its `signal` is the caller's shutdown signal alone. */
export type PreparationGrant = Pick<
  PreparationContext,
  'config' | 'pool' | 'action' | 'runtime' | 'directory' | 'unit' | 'signal'
>;
export type ActionWork = Awaited<ReturnType<typeof readControllerActionWork>>;

/**
 * The controller's configured runner and recorded facts. The commit refuses
 * a proof whose mode, pod identity or exit differs from these.
 */
export const preparationExpectation = (context: PreparationContext) => ({
  ...(context.config.CONTROLLER_PREPARATION_NAMESPACE
    ? { preparation_pod_namespace: context.config.CONTROLLER_PREPARATION_NAMESPACE }
    : {}),
  preparation_pod_mode: true,
  preparation_exit_code: context.launched?.code ?? context.recordedExitCode ?? null,
});
