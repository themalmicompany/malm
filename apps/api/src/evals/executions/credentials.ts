import { secretMatches, secretReferences } from '../secrets.ts';
import type { Transaction } from '../../database/connection.ts';
import { and, eq } from 'drizzle-orm';
import { secrets } from '../database/tables/secrets.ts';
import { evalAgentCredentialEnv, type EvalConfig } from '@malm/eval-contracts';
import type { ApiErrorCode } from '@malm/contracts';

export type CredentialBlocker = { code: ApiErrorCode; message: string };
type SecretReference = ReturnType<typeof secretReferences>[number];
type SecretRow = Awaited<ReturnType<typeof secretRow>>;

const secretRow = async (client: Transaction, reference: SecretReference) => {
  const [row] =
    reference.id && reference.revision
      ? await client
          .select({
            status: secrets.status,
            check_status: secrets.check_status,
            name: secrets.name,
            use: secrets.use,
            auth: secrets.auth,
            destinations: secrets.destinations,
          })
          .from(secrets)
          .where(and(eq(secrets.id, reference.id), eq(secrets.revision, reference.revision)))
          .for('share')
      : [];
  return row;
};

const secretEnabled = (row: SecretRow | undefined, matches: boolean) =>
  matches &&
  row?.status === 'active' &&
  (row.auth.type === 'static' || row.check_status === 'authorized');

const secretCredential = (
  reference: SecretReference,
  row: SecretRow | undefined,
  matches: boolean,
) => ({
  reference: reference.name,
  source: 'customer_secret' as const,
  configured: matches,
  enabled: secretEnabled(row, matches),
  purpose: 'product-test',
  configured_destination: row?.destinations.join(', ') ?? null,
  destination_authorization: 'not_checked' as const,
  live_access: 'not_checked' as const,
  delivery: 'not_checked' as const,
  secret: {
    name: reference.name,
    revision: reference.revision ?? null,
    field: reference.field,
    check_status: row?.check_status ?? 'not_checked',
  },
});

export const secretCredentials = async (client: Transaction, config: EvalConfig) => {
  const connected = [];
  const unsupported: CredentialBlocker[] = [];
  for (const reference of secretReferences(config)) {
    const row = await secretRow(client, reference);
    const matches = Boolean(row && secretMatches(row, reference, config));
    // An OAuth Secret can supply an HTTP MCP bearer token; secretMatches pinned its origin.
    if (matches && row?.auth.type !== 'static' && config.interface.kind !== 'mcp-http') {
      unsupported.push({
        code: 'EXECUTION_PROFILE_UNAVAILABLE',
        message: `Secret ${reference.name} uses OAuth. Use a static Secret, or an OAuth Secret for an HTTP MCP server.`,
      });
    }
    connected.push(secretCredential(reference, row, matches));
  }
  return { connected, unsupported };
};

export const environmentCredentials = (config: EvalConfig) => {
  const modelReferences = new Set(
    config.agents.map((agent) => {
      const key = evalAgentCredentialEnv(agent);
      const reference = config.env?.[key];
      return reference !== undefined && reference.kind === 'env' ? reference.from_env : key;
    }),
  );
  const references = [
    ...new Set(
      Object.values(config.env ?? {}).flatMap((value) =>
        value.kind === 'env' ? [value.from_env] : [],
      ),
    ),
  ].sort();
  return references.map((reference) => {
    const model = modelReferences.has(reference);
    // A stored credential is a Secret now; a named environment reference
    // has no organization-wide binding record to resolve against.
    return {
      reference,
      source: model ? ('operator_model_gateway' as const) : ('organization_binding' as const),
      configured: model ? null : false,
      enabled: model ? null : false,
      purpose: model ? 'model-provider' : null,
      configured_destination: null,
      destination_authorization: 'not_checked' as const,
      live_access: 'not_checked' as const,
      delivery: 'not_checked' as const,
    };
  });
};
