import { and, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Transaction } from '../database/connection.ts';
import {
  ApiError,
  secretMetadataSchema,
  canonicalJson,
  newId,
  toJsonValue,
  type secretCreateSchema,
  type secretReplaceSchema,
  type secretChangeSchema,
} from '@malm/contracts';
import { secrets } from '../evals/database/tables/secrets.ts';
import { readCredentialsPayload } from './encryption.ts';
import type { SecretCipher } from './encryption.ts';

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

export const secretMetadata = (row: typeof secrets.$inferSelect) =>
  secretMetadataSchema.parse({
    id: row.id,
    org_id: row.org_id,
    name: row.name,
    use: row.use,
    auth: row.auth,
    destinations: row.destinations,
    revision: row.revision,
    status: row.status === 'active' ? 'active' : 'disabled',
    check_status: publicCheckStatus[row.check_status] ?? 'not_checked',
    checked_at: row.checked_at?.toISOString() ?? null,
  });
const unavailable = () =>
  new ApiError(404, 'SECRET_NOT_FOUND', 'Secret not found in this organization.');
const conflict = () =>
  new ApiError(
    409,
    'SECRET_CONFLICT',
    'The secret already exists with different data. Read its metadata and resolve the revision before retrying; no credential was overwritten.',
  );
export const readSecret = async (db: Transaction, orgId: string, id: string) => {
  const [row] = await db
    .select()
    .from(secrets)
    .where(and(eq(secrets.org_id, orgId), eq(secrets.id, id)));
  if (!row) {
    throw unavailable();
  }
  return row;
};
export const listSecrets = async (db: Transaction, orgId: string) => ({
  items: (
    await db.select().from(secrets).where(eq(secrets.org_id, orgId)).orderBy(secrets.name).limit(64)
  ).map(secretMetadata),
  // The organization is capped at 64 secrets, so one page is complete.
  next_cursor: null,
});
const requireSpace = async (db: Transaction, orgId: string) => {
  const [count] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(secrets)
    .where(eq(secrets.org_id, orgId));
  if (!count || count.total >= 64) {
    throw new ApiError(
      429,
      'SECRET_LIMIT',
      'Secrets share 64 slots. Review the list and delete an unused secret to free a slot.',
    );
  }
};
const sameValue = (cipher: SecretCipher, row: typeof secrets.$inferSelect, value?: string) =>
  readCredentialsPayload(cipher, row).value === value;

type SecretCreate = {
  orgId: string;
  input: z.infer<typeof secretCreateSchema>;
  cipher: SecretCipher;
};
type SecretChange = {
  orgId: string;
  id: string;
  input: z.infer<typeof secretChangeSchema> | z.infer<typeof secretReplaceSchema>;
  /** `PUT` replaces the value, which an OAuth secret without client secret omits; `DELETE` disables. */
  replacing: boolean;
  cipher: SecretCipher;
};
/** Only a trial secret is sent to destinations, and it needs at least one. */
const requireDestinations = (input: SecretCreate['input']) => {
  if ((input.use === 'trial') !== input.destinations.length > 0) {
    throw new ApiError(
      400,
      'SECRET_DESTINATION_INVALID',
      input.use === 'trial'
        ? 'A trial secret needs at least one approved destination origin.'
        : `A ${input.use} secret takes no destinations; only trial secrets are sent to destination origins.`,
      {
        hint:
          input.use === 'trial'
            ? 'Add the secret again with --destination <https-origin> for each origin the value may be sent to.'
            : 'Add the secret again without --destination.',
      },
    );
  }
};
const requireResourceInScope = (input: SecretCreate['input']) => {
  if (
    input.auth.type === 'oauth2' &&
    input.auth.resource &&
    !input.destinations.includes(new URL(input.auth.resource).origin)
  ) {
    throw new ApiError(
      400,
      'SECRET_SCOPE_MISMATCH',
      'The OAuth resource must belong to an explicitly approved destination origin.',
    );
  }
};
/** A retried create carries the same id, name, use, scope and credentials. */
const sameCreate = (existing: typeof secrets.$inferSelect, create: SecretCreate) =>
  existing.name === create.input.name &&
  existing.use === create.input.use &&
  canonicalJson(toJsonValue(existing.auth)).hash ===
    canonicalJson(toJsonValue(create.input.auth)).hash &&
  canonicalJson(toJsonValue(existing.destinations)).hash ===
    canonicalJson(toJsonValue(create.input.destinations)).hash &&
  sameValue(create.cipher, existing, create.input.value);

export const createSecret = async (db: Transaction, create: SecretCreate) => {
  const { orgId, input, cipher } = create;
  validateValue(input.auth, input.value);
  requireDestinations(input);
  requireResourceInScope(input);
  const id = input.id ?? newId();
  const [existing] = await db
    .select()
    .from(secrets)
    .where(and(eq(secrets.org_id, orgId), eq(secrets.id, id)))
    .limit(1);
  if (existing) {
    if (sameCreate(existing, create)) {
      return secretMetadata(existing);
    }
    throw conflict();
  }
  await requireSpace(db, orgId);
  const [duplicate] = await db
    .select({ id: secrets.id })
    .from(secrets)
    .where(and(eq(secrets.org_id, orgId), eq(secrets.name, input.name)));
  if (duplicate) {
    throw conflict();
  }
  const [row] = await db
    .insert(secrets)
    .values({
      id,
      name: input.name,
      use: input.use,
      kind: input.auth.type,
      auth: input.auth,
      destinations: input.destinations,
      org_id: orgId,
      revision: 1,
      ...cipher.encrypt(JSON.stringify({ value: input.value, history: [] }), {
        org_id: orgId,
        id,
        revision: 1,
      }),
    })
    .returning();
  if (!row) {
    throw conflict();
  }
  return secretMetadata(row);
};

/**
 * Replace a secret's value or disable it at exactly the revision the
 * caller read. The value is replaced in place: the single row keeps its id
 * and name, so every pinned reference must be synchronized again.
 */
/** A replace's checked value, encrypted for the next revision; a delete writes none. */
const replacedValue = (
  { orgId, id, input, replacing, cipher }: SecretChange,
  current: typeof secrets.$inferSelect,
  revision: number,
) => {
  if (!replacing) {
    return {};
  }
  const value = 'value' in input ? input.value : undefined;
  validateValue(current.auth, value);
  return cipher.encrypt(JSON.stringify({ value, history: [] }), { org_id: orgId, id, revision });
};

export const changeSecret = async (db: Transaction, change: SecretChange) => {
  const { orgId, id, input, replacing } = change;
  const current = await readSecret(db, orgId, id);
  if (!replacing && current.status === 'disabled') {
    // Deleting an already disabled secret is a no-op retry.
    return secretMetadata(current);
  }
  if (current.revision !== input.expected_revision) {
    throw conflict();
  }
  const revision = current.revision + 1;
  const [row] = await db
    .update(secrets)
    .set({
      revision,
      status: replacing ? 'active' : 'disabled',
      ...replacedValue(change, current, revision),
      check_status: 'not-checked',
      checked_at: null,
      updated_at: new Date(),
    })
    .where(
      and(eq(secrets.org_id, orgId), eq(secrets.id, id), eq(secrets.revision, current.revision)),
    )
    .returning();
  if (!row) {
    throw conflict();
  }
  return secretMetadata(row);
};

/** A static secret holds one value; an OAuth secret holds only its client secret, when it has one. */
const validateValue = (auth: (typeof secrets.$inferSelect)['auth'], value: string | undefined) => {
  const required = auth.type === 'static' || auth.client_auth !== 'none';
  if (required !== (value !== undefined)) {
    throw new ApiError(
      400,
      'SECRET_VALUE_INVALID',
      required
        ? 'Supply the secret value.'
        : 'This OAuth secret takes no value. OAuth client secrets remain on the product server.',
    );
  }
};
