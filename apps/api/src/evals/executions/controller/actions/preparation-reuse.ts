import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { canonicalJson, sameJson, toJsonValue } from '@malm/contracts';
import {
  controllerExecutionActionSchema,
  controllerPreparedImageSchema,
} from '@malm/eval-contracts';
import type { controllerActionClaimSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { controllerActionWorkRowSchema } from './actions.schema.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import {
  controllerActionEligible,
  staleControllerAction,
  withControllerAction,
} from './ownership.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Action = z.infer<typeof controllerExecutionActionSchema>;
type WorkRow = z.infer<typeof controllerActionWorkRowSchema>;
type PreparedImage = z.infer<typeof controllerPreparedImageSchema>;

export const preparedCandidate = (saved: PreparedImage) => ({
  ...saved.preparation.candidate,
  runtime: { ...saved.preparation.candidate.runtime, image: saved.registry.image },
});

export const adoptPreparedImage = async (
  client: Transaction,
  scope: Scope,
  adopted: { saved: PreparedImage; candidate: ReturnType<typeof preparedCandidate>; next: Action },
) => {
  await ensureControllerExecutionState(client, scope);
  await client.execute(
    sql`UPDATE malm.execution_states SET preparation=${toJsonValue(adopted.candidate)}::jsonb,prepared_image=${toJsonValue(adopted.saved)}::jsonb,action=${toJsonValue(adopted.next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
  );
  await client.execute(
    sql`UPDATE malm.executions SET status=CASE WHEN status='unknown' THEN 'preparing' ELSE status END,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid`,
  );
};

/**
 * The newest accepted image of another execution of the same evaluation, built from
 * this execution's exact config, frozen inputs, builder artifact and resources.
 * The image's owner hashes are the content key, so a changed input never matches.
 */
const reusablePreparedImage = async (client: Transaction, row: WorkRow, action: Action) => {
  const result = await client.execute(
    sql`SELECT s.prepared_image,s.action FROM malm.execution_states s WHERE s.org_id=${row.org_id}::uuid AND s.execution_id<>${row.execution_id}::uuid AND s.prepared_image IS NOT NULL AND EXISTS (SELECT 1 FROM malm.executions e WHERE e.org_id=s.org_id AND e.id=s.execution_id AND e.evaluation_id=${row.evaluation_id}::uuid) ORDER BY s.updated_at DESC LIMIT 5`,
  );
  const configSha256 = canonicalJson(toJsonValue(row.config)).hash;
  for (const candidate of result.rows) {
    const saved = controllerPreparedImageSchema.safeParse(candidate['prepared_image']);
    const source = controllerExecutionActionSchema.safeParse(candidate['action']);
    if (
      saved.success &&
      source.success &&
      saved.data.artifact_sha256 === action.artifact_sha256 &&
      saved.data.preparation.image_export.owner.config_sha256 === configSha256 &&
      saved.data.preparation.image_export.owner.input_sha256 === row.input_manifest.sha256 &&
      sameJson(source.data.resources, action.resources)
    ) {
      return saved.data;
    }
  }
  return null;
};

const reusableClaim = (row: WorkRow, action: Action) =>
  controllerActionEligible(row, action) &&
  action.phase === 'preparation' &&
  action.state === 'claimed' &&
  !row.preparation;

/** Read-only lookup; the controller verifies the image in the registry before committing it. */
export const findReusableControllerPreparation = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, (client, row, action) =>
    reusableClaim(row, action) ? reusablePreparedImage(client, row, action) : Promise.resolve(null),
  );

/** Adopt an already accepted image for this execution instead of building another. */
export const reuseControllerPreparation = (pool: Database, scope: Scope, input: PreparedImage) =>
  withControllerAction(pool, scope, async (client, row, action) => {
    const saved = controllerPreparedImageSchema.parse(input);
    if (
      !reusableClaim(row, action) ||
      row.prepared_image ||
      !sameJson(saved, await reusablePreparedImage(client, row, action))
    ) {
      throw staleControllerAction();
    }
    const next = { ...action, phase: 'trials' as const, state: 'finished' as const };
    await adoptPreparedImage(client, scope, { saved, candidate: preparedCandidate(saved), next });
  });
