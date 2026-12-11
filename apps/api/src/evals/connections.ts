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
/** eval.json may reference only `trial` connections; every delivery path checks this. */
const trialUse = (row: Pick<typeof connections.$inferSelect, 'use'>) => row.use === 'trial';
/** Refuses a pinned row that exists but is not a `trial` connection, naming it and its use. */
const requireTrialUse = (
  row: Pick<typeof connections.$inferSelect, 'name' | 'use'> | undefined,
) => {
  if (row && !trialUse(row)) {
    throw new ApiError(
      409,
      'CONNECTION_USE_NOT_ALLOWED',
      `Connection ${row.name} has use ${row.use}. eval.json may reference only trial connections.`,
      {
        hint: 'Add a trial connection with malm connections add --use trial, reference it in eval.json, then rerun eval setup.',
      },
    );
  }
};
export const observationConnectionMatches = (
  row: Pick<typeof connections.$inferSelect, 'auth' | 'destinations' | 'name' | 'status' | 'use'>,
  ref: ReturnType<typeof observationConnectionReference>[number],
  config: EvalConfigDraft,
) =>
  trialUse(row) &&
  row.name === ref.name &&
  row.auth.type === 'static' &&
  row.auth.fields.includes(ref.field) &&
  row.destinations.includes(linearOrigin) &&
  row.status === 'active' &&
  connectionReferences(config).every((reference) => reference.id !== ref.id);
export const connectionFields = (row: Pick<typeof connections.$inferSelect, 'auth'>) =>
  row.auth.type === 'static' ? row.auth.fields : ['access_token'];
type ConnectionRow = typeof connections.$inferSelect;
type ConnectionReference = ReturnType<typeof connectionReferences>[number];
/** An MCP interface may only send the credential to its own origin, and OAuth only as its Bearer resource. */
const mcpInterfaceRejects = (
  row: Pick<ConnectionRow, 'auth' | 'destinations'>,
  config: EvalConfigDraft,
) => {
  if (config.interface.kind !== 'mcp-http') {
    return false;
  }
  if (!row.destinations.includes(new URL(config.interface.url).origin)) {
    return true;
  }
  return (
    row.auth.type === 'oauth2' &&
    (row.auth.resource !== config.interface.url ||
      config.interface.auth?.key_env === undefined ||
      config.interface.auth.header.toLowerCase() !== 'authorization' ||
      config.interface.auth.prefix !== 'Bearer ')
  );
};
export const connectionMatches = (
  row: Pick<ConnectionRow, 'auth' | 'destinations' | 'name' | 'use'>,
  ref: ConnectionReference,
  config: EvalConfigDraft,
) =>
  trialUse(row) &&
  row.name === ref.name &&
  connectionFields(row).includes(ref.field) &&
  !mcpInterfaceRejects(row, config);

type ExecutionConnectionRead = {
  orgId: string;
  config: EvalConfig;
  purpose: 'runtime' | 'redaction';
};
type ConnectionPin = { id: string; revision: number };
const selectExecutionConnection = async (
  db: Transaction | Database,
  read: ExecutionConnectionRead,
  pin: ConnectionPin,
) => {
  const [row] = await db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.org_id, read.orgId),
        eq(connections.id, pin.id),
        ...(read.purpose === 'runtime' ? [eq(connections.revision, pin.revision)] : []),
      ),
    );
  return row;
};
const assertExecutionConnection = (
  row: ConnectionRow | undefined,
  ref: ConnectionReference,
  read: ExecutionConnectionRead,
) => {
  requireTrialUse(row);
  if (
    !row ||
    !connectionMatches(row, ref, read.config) ||
    (read.purpose === 'runtime' && row.status !== 'active')
  ) {
    throw new ApiError(
      409,
      'CONNECTION_CHANGED',
      'The selected connection or credential field changed or was disabled. Explicitly select and synchronize it; no replacement credential was used.',
    );
  }
  if (
    read.purpose === 'runtime' &&
    row.auth.type === 'oauth2' &&
    row.check_status !== 'authorized'
  ) {
    throw new ApiError(
      409,
      'CONNECTION_RECONNECT_REQUIRED',
      'Complete browser/device authorization for this exact connection version before execution.',
    );
  }
};

/**
 * The caller holds the org lock. OAuth refresh additionally locks only its
 * credential row. Runtime delivery requires the exact pinned revision;
 * redaction reads the current row so retained OAuth history can still redact
 * evidence after the connection was replaced.
 */
export const readExecutionConnections = async (
  db: Transaction | Database,
  {
    orgId,
    config,
    purpose = 'runtime',
  }: Omit<ExecutionConnectionRead, 'purpose'> & { purpose?: ExecutionConnectionRead['purpose'] },
) => {
  const read = { orgId, config, purpose };
  const rows: ConnectionRow[] = [];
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
      row = await selectExecutionConnection(db, read, { id: ref.id, revision: ref.revision });
      if (row) {
        rows.push(row);
      }
    }
    assertExecutionConnection(row, ref, read);
  }
  return rows;
};
const selectPinnedConnection = async (db: Transaction, orgId: string, pin: ConnectionPin) => {
  const [row] = await db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.org_id, orgId),
        eq(connections.id, pin.id),
        eq(connections.revision, pin.revision),
      ),
    )
    .for('share');
  return row;
};
const validateEnvironmentPins = async (db: Transaction, orgId: string, config: EvalConfigDraft) => {
  for (const ref of connectionReferences(config)) {
    if (!ref.id || !ref.revision) {
      continue;
    }
    const row = await selectPinnedConnection(db, orgId, { id: ref.id, revision: ref.revision });
    requireTrialUse(row);
    if (!row || !connectionMatches(row, ref, config)) {
      throw new ApiError(
        404,
        'CONNECTION_NOT_FOUND',
        'The pinned connection, field or destination is not available in this organization. Select the intended connection with eval setup.',
      );
    }
  }
};
const validateObserverPins = async (db: Transaction, orgId: string, config: EvalConfigDraft) => {
  for (const ref of observationConnectionReference(config)) {
    if (!ref.id || !ref.revision) {
      continue;
    }
    const row = await selectPinnedConnection(db, orgId, { id: ref.id, revision: ref.revision });
    requireTrialUse(row);
    if (!row || !observationConnectionMatches(row, ref, config)) {
      throw new ApiError(
        404,
        'CONNECTION_NOT_FOUND',
        'The pinned observer connection must be an active, separate static Connection for https://api.linear.app. Select it with eval setup.',
      );
    }
  }
};
export const validateConnectionPins = async (
  db: Transaction,
  orgId: string,
  config: EvalConfigDraft,
) => {
  await validateEnvironmentPins(db, orgId, config);
  await validateObserverPins(db, orgId, config);
};
