import { and, eq } from 'drizzle-orm';
import type { Database } from '../../../database/connection.ts';
import { ApiError } from '@malm/contracts';
import type { ControllerScope, EvalConfig, EvalScenario } from '@malm/eval-contracts';
import { observationSecretMatches as observationConnectionMatches } from '../../secrets.ts';
import { secrets as connections } from '../../database/tables/secrets.ts';
import { attempts } from '../../database/tables/attempts.ts';
import { scopeControllerConnections } from './credential-gates.ts';
import { attemptKey } from './ownership.ts';
import {
  secretKeyUnavailable as connectionKeyUnavailable,
  loadSecretCipher as loadConnectionCipher,
  readCredentialsPayload,
} from '../../../secrets/encryption.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { LinearObservationError } from './observation.ts';
import { observerTokenSchema } from './observation.schema.ts';

export type ObservationReference = NonNullable<EvalScenario['observation']>['read_secret'];

const referenceFor = (evaluation: EvalConfig, scenarioId: string): ObservationReference => {
  const scenario = evaluation.scenarios.find((entry) => entry.id === scenarioId);
  const reference =
    scenario && 'observation' in scenario ? scenario.observation?.read_secret : undefined;
  if (!reference) {
    throw new Error('The frozen scenario declares no observer secret.');
  }
  return reference;
};

/**
 * Read the exact pinned observer row in the controller's org scope. The after
 * phase runs once the attempt is released, so this deliberately carries no
 * startable gate; it proves the controller still owns the attempt's identity
 * and epoch, then reads the tenant-scoped connection.
 */
export const readObservationConnection = async (
  pool: Database,
  scope: ControllerScope,
  { evaluation, scenarioId }: { evaluation: EvalConfig; scenarioId: string },
) => {
  const reference = referenceFor(evaluation, scenarioId);
  if (!reference.id || !reference.revision) {
    throw new ApiError(
      409,
      'SECRET_REQUIRED',
      'Select and synchronize the observer secret with malm eval setup before execution.',
    );
  }
  const id = reference.id;
  const revision = reference.revision;
  return pool.transaction(async (client) => {
    await scopeControllerConnections(client, scope.org_id);
    // Ownership here has no startable gate so it also holds after release.
    const [owned] = await client
      .select({ trial_id: attempts.trial_id })
      .from(attempts)
      .where(
        and(
          attemptKey(scope),
          eq(attempts.controller_id, scope.controller_id),
          eq(attempts.controller_epoch, scope.controller_epoch),
        ),
      );
    if (!owned) {
      throw new ApiError(
        409,
        'TRIAL_SCOPE_STALE',
        'This controller no longer owns the attempt scope.',
      );
    }
    const [row] = await client
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.org_id, scope.org_id),
          eq(connections.id, id),
          eq(connections.revision, revision),
        ),
      );
    return { reference, row };
  });
};

/** Decrypt the pinned field in memory for one observation phase; never persist it. */
export const resolveObservationCredential = async (
  config: ExecutionControllerConfig,
  input: {
    scope: ControllerScope;
    evaluation: EvalConfig;
    reference: ObservationReference;
    row: typeof connections.$inferSelect | undefined;
  },
) => {
  const { scope, evaluation, reference, row } = input;
  try {
    if (
      !row ||
      row.org_id !== scope.org_id ||
      !observationConnectionMatches(row, reference, evaluation)
    ) {
      throw new ApiError(
        409,
        'SECRET_CHANGED',
        'The pinned observer secret is missing, changed or inactive, or shares the agent credential.',
      );
    }
    const cipher = await loadConnectionCipher(config.CONNECTION_KEYS_FILE);
    if (!cipher) {
      throw connectionKeyUnavailable();
    }
    const token = observerTokenSchema.safeParse(
      readCredentialsPayload(cipher, row).values[reference.field],
    );
    if (!token.success) {
      throw new ApiError(
        409,
        'SECRET_FIELD_UNAVAILABLE',
        'The pinned observer secret has no valid value for its field.',
      );
    }
    return token.data;
  } catch (error) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_CREDENTIAL_UNAVAILABLE',
      'The pinned Linear read secret is missing, inactive, changed or unreadable.',
      { cause: error },
    );
  }
};
