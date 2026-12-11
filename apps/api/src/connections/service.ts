import { and, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Transaction } from '../database/connection.ts';
import {
  ApiError,
  connectionMetadataSchema,
  canonicalJson,
  newId,
  toJsonValue,
  type connectionCreateSchema,
  type connectionReplaceSchema,
  type connectionChangeSchema,
} from '@malm/contracts';
import { connections } from '../evals/database/tables/connections.ts';
import { readCredentialsPayload } from './encryption.ts';
import type { ConnectionCipher } from './encryption.ts';

/** The public API names check statuses with underscores; the table stores them kebab-cased. */
const publicCheckStatus: Record<
  string,
  'not_checked' | 'authorized' | 'reconnect_required' | 'unavailable'
> = {
  'not-checked': 'not_checked',
  authorized: 'authorized',
  'reconnect-required': 'reconnect_required',
  unavailable: 'unavailable',
};

export const connectionMetadata = (row: typeof connections.$inferSelect) =>
  connectionMetadataSchema.parse({
    id: row.id,
    org_id: row.org_id,
    name: row.name,
    use: row.use,
    auth: row.auth,
    destinations: row.destinations,
    fields: row.auth.type === 'static' ? row.auth.fields : ['access_token'],
    revision: row.revision,
    status: row.status === 'active' ? 'active' : 'disabled',
    check_status: publicCheckStatus[row.check_status] ?? 'not_checked',
    checked_at: row.checked_at?.toISOString() ?? null,
  });
const unavailable = () =>
  new ApiError(404, 'CONNECTION_NOT_FOUND', 'Connection not found in this organization.');
const conflict = () =>
  new ApiError(
    409,
    'CONNECTION_CONFLICT',
    'The connection already exists with different data. Read its metadata and resolve the revision before retrying; no credential was overwritten.',
  );
export const readConnection = async (db: Transaction, orgId: string, id: string) => {
  const [row] = await db
    .select()
    .from(connections)
    .where(and(eq(connections.org_id, orgId), eq(connections.id, id)));
  if (!row) {
    throw unavailable();
  }
  return row;
};
export const listConnections = async (db: Transaction, orgId: string) => ({
  items: (
    await db
      .select()
      .from(connections)
      .where(eq(connections.org_id, orgId))
      .orderBy(connections.name)
      .limit(64)
  ).map(connectionMetadata),
  // The organization is capped at 64 connections, so one page is complete.
  next_cursor: null,
});
const requireSpace = async (db: Transaction, orgId: string) => {
  const [count] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(connections)
    .where(eq(connections.org_id, orgId));
  if (!count || count.total >= 64) {
    throw new ApiError(
      429,
      'CONNECTION_LIMIT',
      'Connections share 64 slots. Review the list and delete an unused connection to free a slot.',
    );
  }
};
const sameCredentialValues = (
  cipher: ConnectionCipher,
  row: typeof connections.$inferSelect,
  values: Record<string, string>,
) =>
  canonicalJson(toJsonValue(readCredentialsPayload(cipher, row).values)).hash ===
  canonicalJson(toJsonValue(values)).hash;

type ConnectionCreate = {
  orgId: string;
  input: z.infer<typeof connectionCreateSchema>;
  cipher: ConnectionCipher;
};
type ConnectionChange = {
  orgId: string;
  id: string;
  input: z.infer<typeof connectionChangeSchema> | z.infer<typeof connectionReplaceSchema>;
  cipher: ConnectionCipher;
};
const requireResourceInScope = (input: ConnectionCreate['input']) => {
  if (
    input.auth.type === 'oauth2' &&
    input.auth.resource &&
    !input.destinations.includes(new URL(input.auth.resource).origin)
  ) {
    throw new ApiError(
      400,
      'CONNECTION_SCOPE_MISMATCH',
      'The OAuth resource must belong to an explicitly approved destination origin.',
    );
  }
};
/** A retried create carries the same id, name, use, scope and credentials. */
const sameCreate = (existing: typeof connections.$inferSelect, create: ConnectionCreate) =>
  existing.name === create.input.name &&
  existing.use === create.input.use &&
  canonicalJson(toJsonValue(existing.auth)).hash ===
    canonicalJson(toJsonValue(create.input.auth)).hash &&
  canonicalJson(toJsonValue(existing.destinations)).hash ===
    canonicalJson(toJsonValue(create.input.destinations)).hash &&
  sameCredentialValues(create.cipher, existing, create.input.credentials);

export const createConnection = async (db: Transaction, create: ConnectionCreate) => {
  const { orgId, input, cipher } = create;
  validateCredentials(input.auth, input.credentials);
  requireResourceInScope(input);
  const id = input.id ?? newId();
  const [existing] = await db
    .select()
    .from(connections)
    .where(and(eq(connections.org_id, orgId), eq(connections.id, id)))
    .limit(1);
  if (existing) {
    if (sameCreate(existing, create)) {
      return connectionMetadata(existing);
    }
    throw conflict();
  }
  await requireSpace(db, orgId);
  const [duplicate] = await db
    .select({ id: connections.id })
    .from(connections)
    .where(and(eq(connections.org_id, orgId), eq(connections.name, input.name)));
  if (duplicate) {
    throw conflict();
  }
  const [row] = await db
    .insert(connections)
    .values({
      id,
      name: input.name,
      use: input.use,
      kind: input.auth.type,
      auth: input.auth,
      destinations: input.destinations,
      org_id: orgId,
      revision: 1,
      ...cipher.encrypt(JSON.stringify({ values: input.credentials, history: [] }), orgId, id, 1),
    })
    .returning();
  if (!row) {
    throw conflict();
  }
  return connectionMetadata(row);
};

/**
 * Replace a connection's credentials or disable it at exactly the revision the
 * caller read. Credentials are replaced in place: the single row keeps its id
 * and name, so every pinned reference must be synchronized again.
 */
export const changeConnection = async (
  db: Transaction,
  { orgId, id, input, cipher }: ConnectionChange,
) => {
  const current = await readConnection(db, orgId, id);
  const replacing = 'credentials' in input;
  if (!replacing && current.status === 'disabled') {
    // Deleting an already disabled connection is a no-op retry.
    return connectionMetadata(current);
  }
  if (current.revision !== input.expected_revision) {
    throw conflict();
  }
  if (replacing) {
    validateCredentials(current.auth, input.credentials);
  }
  const revision = current.revision + 1;
  const [row] = await db
    .update(connections)
    .set({
      revision,
      status: replacing ? 'active' : 'disabled',
      ...(replacing
        ? cipher.encrypt(
            JSON.stringify({ values: input.credentials, history: [] }),
            orgId,
            id,
            revision,
          )
        : {}),
      check_status: 'not-checked',
      checked_at: null,
      updated_at: new Date(),
    })
    .where(
      and(
        eq(connections.org_id, orgId),
        eq(connections.id, id),
        eq(connections.revision, current.revision),
      ),
    )
    .returning();
  if (!row) {
    throw conflict();
  }
  return connectionMetadata(row);
};

const validateCredentials = (
  auth: (typeof connections.$inferSelect)['auth'],
  values: Record<string, string>,
) => {
  const expected =
    auth.type === 'static' ? auth.fields : auth.client_auth === 'none' ? [] : ['client_secret'];
  if (
    new Set(expected).size !== expected.length ||
    JSON.stringify(Object.keys(values).sort()) !== JSON.stringify([...expected].sort())
  ) {
    throw new ApiError(
      400,
      'CONNECTION_FIELDS_INVALID',
      'Supply exactly the declared credential fields. OAuth client secrets remain on the product server.',
    );
  }
};
