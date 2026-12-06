import { and, eq } from 'drizzle-orm';
import type { Transaction, Database } from '../database/connection.ts';
import { ApiError } from '@malm/contracts';
import {
  MTEST_LINEAR_ENDPOINT,
  evalConnectionReferenceSchema,
  observationConnectionReference,
  type EvalConfig,
  type EvalConfigDraft,
} from '@malm/eval-contracts';
import { connections } from './database/tables/connections.ts';

export { observationConnectionReference };
export const connectionReferences = (config: EvalConfigDraft) =>
  Object.values(config.env ?? {}).flatMap((value) =>
    value.kind === 'connection' ? [evalConnectionReferenceSchema.parse(value)] : [],
  );
const linearOrigin = new URL(MTEST_LINEAR_ENDPOINT).origin;
export const observationConnectionMatches = (
  row: Pick<typeof connections.$inferSelect, 'auth' | 'destinations' | 'name' | 'status'>,
  ref: ReturnType<typeof observationConnectionReference>[number],
  config: EvalConfigDraft,
) =>
  row.name === ref.name &&
  row.auth.type === 'static' &&
  row.auth.fields.includes(ref.field) &&
  row.destinations.includes(linearOrigin) &&
  row.status === 'active' &&
  connectionReferences(config).every((reference) => reference.id !== ref.id);
export const connectionFields = (row: Pick<typeof connections.$inferSelect, 'auth'>) =>
  row.auth.type === 'static' ? row.auth.fields : ['access_token'];
export const connectionMatches = (
  row: Pick<typeof connections.$inferSelect, 'auth' | 'destinations' | 'name'>,
  ref: ReturnType<typeof connectionReferences>[number],
  config: EvalConfigDraft,
) =>
  row.name === ref.name &&
  connectionFields(row).includes(ref.field) &&
  !(
    config.interface.kind === 'mcp-http' &&
    (!row.destinations.includes(new URL(config.interface.url).origin) ||
      (row.auth.type === 'oauth2' &&
        (row.auth.resource !== config.interface.url ||
          config.interface.auth?.key_env === undefined ||
          config.interface.auth.header.toLowerCase() !== 'authorization' ||
          config.interface.auth.prefix !== 'Bearer ' ||
          ref.file_path !== undefined)))
  );

/**
 * The caller holds the org lock. OAuth refresh additionally locks only its
 * credential row. Runtime delivery requires the exact pinned revision;
 * redaction reads the current row so retained OAuth history can still redact
 * evidence after the connection was replaced.
 */
export const readExecutionConnections = async (
  db: Transaction | Database,
  orgId: string,
  config: EvalConfig,
  purpose: 'runtime' | 'redaction' = 'runtime',
) => {
  const rows: (typeof connections.$inferSelect)[] = [];
  for (const ref of connectionReferences(config)) {
    if (!ref.id || !ref.revision) {
      throw new ApiError(
        409,
        'CONNECTION_REQUIRED',
        'Select and synchronize the named connection with malm eval setup before execution.',
      );
    }
    let row = rows.find((item) => item.id === ref.id);
    if (!row) {
      [row] = await db
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.org_id, orgId),
            eq(connections.id, ref.id),
            ...(purpose === 'runtime' ? [eq(connections.revision, ref.revision)] : []),
          ),
        );
      if (row) {
        rows.push(row);
      }
    }
    if (
      !row ||
      !connectionMatches(row, ref, config) ||
      (purpose === 'runtime' && row.status !== 'active')
    ) {
      throw new ApiError(
        409,
        'CONNECTION_CHANGED',
        'The selected connection or credential field changed or was disabled. Explicitly select and synchronize it; no replacement credential was used.',
      );
    }
    if (purpose === 'runtime' && row.auth.type === 'oauth2' && row.check_status !== 'authorized') {
      throw new ApiError(
        409,
        'CONNECTION_RECONNECT_REQUIRED',
        'Complete browser/device authorization for this exact connection version before execution.',
      );
    }
  }
  return rows;
};
export const validateConnectionPins = async (
  db: Transaction,
  orgId: string,
  config: EvalConfigDraft,
) => {
  for (const ref of connectionReferences(config)) {
    if (!ref.id || !ref.revision) {
      continue;
    }
    const [row] = await db
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.org_id, orgId),
          eq(connections.id, ref.id),
          eq(connections.revision, ref.revision),
        ),
      )
      .for('share');
    if (!row || !connectionMatches(row, ref, config)) {
      throw new ApiError(
        404,
        'CONNECTION_NOT_FOUND',
        'The pinned connection, field or destination is not available in this organization. Select the intended connection with eval setup.',
      );
    }
  }
  for (const ref of observationConnectionReference(config)) {
    if (!ref.id || !ref.revision) {
      continue;
    }
    const [row] = await db
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.org_id, orgId),
          eq(connections.id, ref.id),
          eq(connections.revision, ref.revision),
        ),
      )
      .for('share');
    if (!row || !observationConnectionMatches(row, ref, config)) {
      throw new ApiError(
        404,
        'CONNECTION_NOT_FOUND',
        'The pinned observer connection must be an active, separate static Connection for https://api.linear.app. Select it with eval setup.',
      );
    }
  }
};
