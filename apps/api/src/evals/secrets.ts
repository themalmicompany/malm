import { and, eq } from 'drizzle-orm';
import type { Transaction, Database } from '../database/connection.ts';
import { ApiError } from '@malm/contracts';
import {
  MTEST_LINEAR_ENDPOINT,
  evalSecretReferenceSchema,
  observationSecretReference,
  type EvalConfig,
  type EvalConfigDraft,
} from '@malm/eval-contracts';
import { secrets } from './database/tables/secrets.ts';

export { observationSecretReference };
export const secretReferences = (config: EvalConfigDraft) =>
  Object.values(config.env ?? {}).flatMap((value) =>
    value.kind === 'secret' ? [evalSecretReferenceSchema.parse(value)] : [],
  );
const linearOrigin = new URL(MTEST_LINEAR_ENDPOINT).origin;
/** eval.json may reference only `trial` secrets; every delivery path checks this. */
const trialUse = (row: Pick<typeof secrets.$inferSelect, 'use'>) => row.use === 'trial';
/** Refuses a pinned row that exists but is not a `trial` secret, naming it and its use. */
const requireTrialUse = (row: Pick<typeof secrets.$inferSelect, 'name' | 'use'> | undefined) => {
  if (row && !trialUse(row)) {
    throw new ApiError(
      409,
      'SECRET_USE_NOT_ALLOWED',
      `Secret ${row.name} has use ${row.use}. eval.json may reference only trial secrets.`,
      {
        hint: 'Add a trial secret with malm secrets add --use trial, reference it in eval.json, then rerun eval setup.',
      },
    );
  }
};
export const observationSecretMatches = (
  row: Pick<typeof secrets.$inferSelect, 'auth' | 'destinations' | 'name' | 'status' | 'use'>,
  ref: ReturnType<typeof observationSecretReference>[number],
  config: EvalConfigDraft,
) =>
  trialUse(row) &&
  row.name === ref.name &&
  row.auth.type === 'static' &&
  row.auth.fields.includes(ref.field) &&
  row.destinations.includes(linearOrigin) &&
  row.status === 'active' &&
  secretReferences(config).every((reference) => reference.id !== ref.id);
export const secretFields = (row: Pick<typeof secrets.$inferSelect, 'auth'>) =>
  row.auth.type === 'static' ? row.auth.fields : ['access_token'];
type SecretRow = typeof secrets.$inferSelect;
type SecretReference = ReturnType<typeof secretReferences>[number];
/** An MCP interface may only send the credential to its own origin, and OAuth only as its Bearer resource. */
const mcpInterfaceRejects = (
  row: Pick<SecretRow, 'auth' | 'destinations'>,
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
export const secretMatches = (
  row: Pick<SecretRow, 'auth' | 'destinations' | 'name' | 'use'>,
  ref: SecretReference,
  config: EvalConfigDraft,
) =>
  trialUse(row) &&
  row.name === ref.name &&
  secretFields(row).includes(ref.field) &&
  !mcpInterfaceRejects(row, config);

type ExecutionSecretRead = {
  orgId: string;
  config: EvalConfig;
  purpose: 'runtime' | 'redaction';
};
type SecretPin = { id: string; revision: number };
const selectExecutionSecret = async (
  db: Transaction | Database,
  read: ExecutionSecretRead,
  pin: SecretPin,
) => {
  const [row] = await db
    .select()
    .from(secrets)
    .where(
      and(
        eq(secrets.org_id, read.orgId),
        eq(secrets.id, pin.id),
        ...(read.purpose === 'runtime' ? [eq(secrets.revision, pin.revision)] : []),
      ),
    );
  return row;
};
const assertExecutionSecret = (
  row: SecretRow | undefined,
  ref: SecretReference,
  read: ExecutionSecretRead,
) => {
  requireTrialUse(row);
  if (
    !row ||
    !secretMatches(row, ref, read.config) ||
    (read.purpose === 'runtime' && row.status !== 'active')
  ) {
    throw new ApiError(
      409,
      'SECRET_CHANGED',
      'The selected secret or credential field changed or was disabled. Explicitly select and synchronize it; no replacement credential was used.',
    );
  }
  if (
    read.purpose === 'runtime' &&
    row.auth.type === 'oauth2' &&
    row.check_status !== 'authorized'
  ) {
    throw new ApiError(
      409,
      'SECRET_RECONNECT_REQUIRED',
      'Complete browser/device authorization for this exact secret version before execution.',
    );
  }
};

/**
 * The caller holds the org lock. OAuth refresh additionally locks only its
 * credential row. Runtime delivery requires the exact pinned revision;
 * redaction reads the current row so retained OAuth history can still redact
 * evidence after the secret was replaced.
 */
export const readExecutionSecrets = async (
  db: Transaction | Database,
  {
    orgId,
    config,
    purpose = 'runtime',
  }: Omit<ExecutionSecretRead, 'purpose'> & { purpose?: ExecutionSecretRead['purpose'] },
) => {
  const read = { orgId, config, purpose };
  const rows: SecretRow[] = [];
  for (const ref of secretReferences(config)) {
    if (!ref.id || !ref.revision) {
      throw new ApiError(
        409,
        'SECRET_REQUIRED',
        'Select and synchronize the named secret with malm eval setup before execution.',
      );
    }
    let row = rows.find((item) => item.id === ref.id);
    if (!row) {
      row = await selectExecutionSecret(db, read, { id: ref.id, revision: ref.revision });
      if (row) {
        rows.push(row);
      }
    }
    assertExecutionSecret(row, ref, read);
  }
  return rows;
};
const selectPinnedSecret = async (db: Transaction, orgId: string, pin: SecretPin) => {
  const [row] = await db
    .select()
    .from(secrets)
    .where(
      and(eq(secrets.org_id, orgId), eq(secrets.id, pin.id), eq(secrets.revision, pin.revision)),
    )
    .for('share');
  return row;
};
const validateEnvironmentPins = async (db: Transaction, orgId: string, config: EvalConfigDraft) => {
  for (const ref of secretReferences(config)) {
    if (!ref.id || !ref.revision) {
      continue;
    }
    const row = await selectPinnedSecret(db, orgId, { id: ref.id, revision: ref.revision });
    requireTrialUse(row);
    if (!row || !secretMatches(row, ref, config)) {
      throw new ApiError(
        404,
        'SECRET_NOT_FOUND',
        'The pinned secret, field or destination is not available in this organization. Select the intended secret with eval setup.',
      );
    }
  }
};
const validateObserverPins = async (db: Transaction, orgId: string, config: EvalConfigDraft) => {
  for (const ref of observationSecretReference(config)) {
    if (!ref.id || !ref.revision) {
      continue;
    }
    const row = await selectPinnedSecret(db, orgId, { id: ref.id, revision: ref.revision });
    requireTrialUse(row);
    if (!row || !observationSecretMatches(row, ref, config)) {
      throw new ApiError(
        404,
        'SECRET_NOT_FOUND',
        'The pinned observer secret must be an active, separate static Secret for https://api.linear.app. Select it with eval setup.',
      );
    }
  }
};
export const validateSecretPins = async (
  db: Transaction,
  orgId: string,
  config: EvalConfigDraft,
) => {
  await validateEnvironmentPins(db, orgId, config);
  await validateObserverPins(db, orgId, config);
};
