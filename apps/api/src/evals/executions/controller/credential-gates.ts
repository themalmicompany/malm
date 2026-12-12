import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from '../../../database/connection.ts';
import type { JsonValue } from '@malm/contracts';
import {
  evalAgentCredentialEnv,
  observationSecretReference as observationConnectionReference,
  type EvalConfig,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { controllerCredentialPolicySchema } from '../../model-gateway/gateway.schema.ts';
import { controllerGateRowSchema } from './ownership.schema.ts';

export const scopeControllerConnections = async (client: Transaction, orgId: string) => {
  await client.execute(sql`SELECT set_config('malm.org_id', ${orgId}, true)`);
};

/**
 * One pinned credential: a stored Connection whose revision, destination and
 * field still match the frozen reference. A secret is a Connection with the
 * single field `value`, so both resources resolve through this one table.
 */
const connectionLive = ({
  orgId,
  reference,
  revision,
  destination,
  observerIds,
}: Record<'orgId' | 'reference' | 'revision' | 'destination' | 'observerIds', SQL>) => sql`(
  EXISTS(SELECT 1 FROM malm.secrets c
    WHERE c.org_id=${orgId} AND c.name=${reference}
      AND c.revision::text=${revision} AND c.status='active' AND c.kind='static' AND c.use='trial'
      AND (c.auth->'fields') ? 'value'
      AND c.destinations ? (${destination})
      AND NOT ((${observerIds}) ? c.id::text))
)`;

export type ControllerPreparationCredentialPolicy = z.infer<
  typeof controllerCredentialPolicySchema
> & { vault?: JsonValue };

/** Match the originally resolved binding inside the action transaction. */
export const controllerPreparationCredentialsLive = async (
  client: Transaction,
  orgId: string,
  {
    config,
    policy,
  }: { config: EvalConfig; policy: readonly ControllerPreparationCredentialPolicy[] },
) => {
  const modelKeys = new Set(config.agents.map(evalAgentCredentialEnv));
  const references = Object.entries(config.env ?? {}).flatMap(([name, value]) =>
    !modelKeys.has(name) && value.kind === 'env' ? [value.from_env] : [],
  );
  if (!references.length) {
    return true;
  }
  const observers = observationConnectionReference(config).flatMap(({ id }) => (id ? [id] : []));
  const observerIds = sql`${JSON.stringify(observers)}::jsonb`;
  await scopeControllerConnections(client, orgId);
  const result = await client.execute(sql`SELECT NOT EXISTS(
    SELECT 1 FROM unnest(${sql.param(references)}::text[]) r(reference)
    WHERE NOT EXISTS(
      SELECT 1 FROM jsonb_array_elements(${JSON.stringify(policy)}::jsonb) p
      WHERE p->>'reference'=r.reference
        AND ${connectionLive({
          orgId: sql`${orgId}::uuid`,
          reference: sql`r.reference`,
          revision: sql`p->>'revision'`,
          destination: sql`p->>'destination'`,
          observerIds,
        })}
    )
  ) AS live`);
  return controllerGateRowSchema.parse(result.rows[0]).live;
};

/** Binding and Connection changes fence launch, start and lease renewal. */
export const controllerCredentialsLive = async (
  client: Transaction,
  scope: {
    org_id: string;
    execution_id: string;
    request_id: string;
    trial_id: string;
    attempt: number;
  },
  pendingPolicy?: z.infer<typeof controllerCredentialPolicySchema>[],
) => {
  await scopeControllerConnections(client, scope.org_id);
  const observerIds = sql`COALESCE((
    SELECT jsonb_agg(s->'observation'->'read_secret'->>'id')
    FROM jsonb_array_elements(e.config->'scenarios') s
    WHERE s->'observation'->'read_secret'->>'id' IS NOT NULL
  ),'[]'::jsonb)`;
  const policies = pendingPolicy
    ? sql`SELECT value FROM jsonb_array_elements(${JSON.stringify(pendingPolicy)}::jsonb)`
    : sql`SELECT p.value FROM malm.model_grants g
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(g.scope->'credential_policy','[]'::jsonb)) p
        WHERE g.org_id=e.org_id AND g.execution_id=e.id
          AND g.scope->>'request_id'=${scope.request_id} AND g.scope->>'trial_id'=${scope.trial_id}
          AND g.scope->>'attempt'=${String(scope.attempt)} AND g.scope->>'purpose'='task'`;
  const result = await client.execute(sql`SELECT EXISTS(
    SELECT 1 FROM malm.executions e
    WHERE e.org_id=${scope.org_id}::uuid AND e.id=${scope.execution_id}::uuid
      AND NOT EXISTS(
        SELECT 1 FROM LATERAL (${policies}) policy(p)
        WHERE NOT COALESCE((${connectionLive({
          orgId: sql`e.org_id`,
          reference: sql`p->>'reference'`,
          revision: sql`p->>'revision'`,
          destination: sql`p->>'destination'`,
          observerIds,
        })}),false)
      )
      AND NOT EXISTS(
        SELECT 1 FROM jsonb_each(COALESCE(e.config->'env','{}'::jsonb)) b
        WHERE b.value->>'kind'='secret'
        AND NOT EXISTS(
          SELECT 1 FROM malm.secrets c
          WHERE c.org_id=e.org_id AND c.id=(b.value->>'id')::uuid AND c.revision::text=b.value->>'revision'
            AND c.name=b.value->>'name' AND c.status='active' AND c.use='trial'
            AND ((c.kind='static' AND (c.auth->'fields') ? (b.value->>'field'))
              OR (c.kind='oauth2' AND c.check_status='authorized' AND b.value->>'field'='access_token'))
            AND NOT (${observerIds} ? c.id::text)
        )
      )
  ) AS live`);
  return controllerGateRowSchema.parse(result.rows[0]).live;
};
