import { connectionMatches, connectionReferences } from '../connections.ts';
import type { Transaction } from '../../database/connection.ts';
import { and, eq } from 'drizzle-orm';
import { connections } from '../database/tables/connections.ts';
import { evalAgentCredentialEnv, type EvalConfig } from '@malm/eval-contracts';
import type { ApiErrorCode } from '@malm/contracts';

export type CredentialBlocker = { code: ApiErrorCode; message: string };
type ConnectionReference = ReturnType<typeof connectionReferences>[number];
type ConnectionRow = Awaited<ReturnType<typeof connectionRow>>;

const connectionRow = async (client: Transaction, reference: ConnectionReference) => {
  const [row] =
    reference.id && reference.revision
      ? await client
          .select({
            status: connections.status,
            check_status: connections.check_status,
            name: connections.name,
            use: connections.use,
            auth: connections.auth,
            destinations: connections.destinations,
          })
          .from(connections)
          .where(
            and(eq(connections.id, reference.id), eq(connections.revision, reference.revision)),
          )
          .for('share')
      : [];
  return row;
};

const connectionEnabled = (row: ConnectionRow | undefined, matches: boolean) =>
  matches &&
  row?.status === 'active' &&
  (row.auth.type === 'static' || row.check_status === 'authorized');

const connectionCredential = (
  reference: ConnectionReference,
  row: ConnectionRow | undefined,
  matches: boolean,
) => ({
  reference: reference.name,
  source: 'customer_connection' as const,
  configured: matches,
  enabled: connectionEnabled(row, matches),
  purpose: 'product-test',
  configured_destination: row?.destinations.join(', ') ?? null,
  destination_authorization: 'not_checked' as const,
  live_access: 'not_checked' as const,
  delivery: 'not_checked' as const,
  connection: {
    name: reference.name,
    revision: reference.revision ?? null,
    field: reference.field,
    check_status: row?.check_status ?? 'not_checked',
  },
});

export const connectionCredentials = async (client: Transaction, config: EvalConfig) => {
  const connected = [];
  const unsupported: CredentialBlocker[] = [];
  for (const reference of connectionReferences(config)) {
    const row = await connectionRow(client, reference);
    const matches = Boolean(row && connectionMatches(row, reference, config));
    // An OAuth Connection can supply an HTTP MCP bearer token; connectionMatches pinned its origin.
    if (matches && row?.auth.type !== 'static' && config.interface.kind !== 'mcp-http') {
      unsupported.push({
        code: 'EXECUTION_PROFILE_UNAVAILABLE',
        message: `Connection ${reference.name} uses OAuth. Use a static Connection, or an OAuth Connection for an HTTP MCP server.`,
      });
    }
    connected.push(connectionCredential(reference, row, matches));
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
    // A stored credential is a Connection now; a named environment reference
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
