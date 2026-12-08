import { and, desc, eq, isNull, lt, or } from 'drizzle-orm';
import { defaultKeyHasher } from '@better-auth/api-key';
import { APIError } from 'better-auth/api';
import {
  ApiError,
  apiKeyCreatedSchema,
  apiKeyListSchema,
  type ActorPrincipal,
} from '@malm/contracts';
import { apikey, type AuthDatabase, organization as organizationTable } from './database/schema.ts';

/** `last_request` is rewritten at most this often per key, so a busy key never contends on its row. */
const API_KEY_LAST_USED_INTERVAL_MS = 60_000;

/** The api-key plugin's server-side create endpoint, which its base plugin type hides. */
export type CreateApiKey = (input: {
  body: { name?: string; organizationId?: string; userId?: string };
}) => Promise<{
  id: string;
  key: string;
  name: string | null;
  start: string | null;
  referenceId: string;
  expiresAt: Date | null;
  createdAt: Date;
}>;

/**
 * Verifies an organization API key (`malm_`) with one read-only lookup of the
 * SHA-256 key hash the api-key plugin stores. The plugin's own `verifyApiKey`
 * writes the key row on every request, so concurrent requests with one key
 * queued on that row lock and a timed-out write became a spurious 401. A
 * missing (revoked), disabled or expired key is refused. The row's
 * `reference_id` is the Better Auth organization id, which is also the product
 * row's `id`, so the principal feeds `inOrganization` with no change. A key
 * whose organization was deleted has no tenant to reach and is refused like an
 * unknown key; a suspended organization is refused later by `inOrganization`.
 * The secret is never logged.
 */
export const apiKeyVerifier = (
  database: AuthDatabase,
  ensureProductOrganization: (organization: { id: string }) => Promise<void>,
) => {
  /**
   * Usage is shown in the key list, so record it, but off the request path, at
   * most once a minute per key and with one write in flight per key (a blocked
   * write must not drain the connection pool). A failed write never fails a request.
   */
  const recordingKeys = new Set<string>();
  const recordApiKeyUse = (keyId: string) => {
    if (recordingKeys.has(keyId)) {
      return;
    }
    recordingKeys.add(keyId);
    void database
      .update(apikey)
      .set({ last_request: new Date() })
      .where(
        and(
          eq(apikey.id, keyId),
          or(
            isNull(apikey.last_request),
            lt(apikey.last_request, new Date(Date.now() - API_KEY_LAST_USED_INTERVAL_MS)),
          ),
        ),
      )
      .catch((error: unknown) => {
        console.warn('Could not record API key usage.', { key_id: keyId, error });
      })
      .finally(() => recordingKeys.delete(keyId));
  };

  return async (secret: string): Promise<ActorPrincipal> => {
    const [key] = await database
      .select({
        id: apikey.id,
        referenceId: apikey.reference_id,
        enabled: apikey.enabled,
        expiresAt: apikey.expires_at,
      })
      .from(apikey)
      .where(eq(apikey.key, await defaultKeyHasher(secret)))
      .limit(1);
    if (!key || !key.enabled || (key.expiresAt !== null && key.expiresAt.getTime() <= Date.now())) {
      throw new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid organization API key.');
    }
    const [linked] = await database
      .select({ name: organizationTable.name })
      .from(organizationTable)
      .where(eq(organizationTable.id, key.referenceId))
      .limit(1);
    if (!linked) {
      throw new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid organization API key.');
    }
    // The same idempotent repair `resolvePrincipal` runs for a lost product row.
    await ensureProductOrganization({ id: key.referenceId });
    recordApiKeyUse(key.id);
    return {
      actor: { kind: 'api-key', id: key.id },
      org_id: key.referenceId,
      organization_name: linked.name,
    };
  };
};

/**
 * Creates an organization API key through the plugin, server-side: the key
 * generation, SHA-256 hash, `malm_` prefix, `start`, `reference_id` and fixed
 * 90-day expiry are exactly what `verifyApiKey` reads, with no hand-rolled
 * hash. `userId` and `organizationId` replace the browser session the plugin's
 * own HTTP endpoint requires, and the plugin re-checks the caller's membership
 * and role. The secret is returned once here and never logged.
 */
export const apiKeyCreator =
  (api: { createApiKey?: CreateApiKey }) =>
  async (organizationId: string, userId: string, name: string) => {
    const create = api.createApiKey;
    if (!create) {
      throw new Error('The organization API key plugin is not mounted.');
    }
    let created: Awaited<ReturnType<typeof create>>;
    try {
      created = await create({ body: { name, organizationId, userId } });
    } catch (error) {
      // The route guard checked the caller's role, but a role change between
      // that check and the plugin's own membership check surfaces as the
      // plugin's FORBIDDEN APIError, which the error handler would otherwise
      // report as 503. Map it to the same refusal the route guard uses.
      if (error instanceof APIError && error.status === 'FORBIDDEN') {
        throw new ApiError(
          403,
          'ORG_ADMIN_REQUIRED',
          'An organization admin must perform this action.',
        );
      }
      throw error;
    }
    if (created.expiresAt === null) {
      throw new Error('The API key plugin returned a key without an expiry.');
    }
    return apiKeyCreatedSchema.parse({
      id: created.id,
      name: created.name ?? '',
      start: created.start ?? '',
      key: created.key,
      created_at: created.createdAt.toISOString(),
      expires_at: created.expiresAt.toISOString(),
    });
  };

/**
 * Lists an organization's keys straight from the auth pool. The plugin's own
 * `/api-key/list` endpoint is disabled (`disabledPaths`) and would need a
 * browser session anyway, so the product API reads the same `auth.apikey` rows
 * the plugin owns. No secret and no hash reach the response; `last_request`
 * is the key's last successful verification.
 */
export const listOrganizationApiKeys = async (database: AuthDatabase, organizationId: string) => {
  const rows = await database
    .select({
      id: apikey.id,
      name: apikey.name,
      start: apikey.start,
      created_at: apikey.created_at,
      expires_at: apikey.expires_at,
      last_request: apikey.last_request,
    })
    .from(apikey)
    .where(eq(apikey.reference_id, organizationId))
    .orderBy(desc(apikey.created_at));
  return apiKeyListSchema.parse({
    items: rows.map((row) => ({
      id: row.id,
      name: row.name ?? '(unnamed)',
      start: row.start ?? '',
      created_at: row.created_at.toISOString(),
      expires_at: row.expires_at === null ? '' : row.expires_at.toISOString(),
      last_used_at: row.last_request === null ? null : row.last_request.toISOString(),
    })),
    next_cursor: null,
  });
};

/**
 * Revokes a key by deleting its row, scoped to the caller's organization: a
 * key id from another organization matches nothing and is refused 404 without
 * deleting anything. The next request with the key answers 401 `ORG_API_KEY_INVALID`.
 */
export const revokeOrganizationApiKey = async (
  database: AuthDatabase,
  organizationId: string,
  keyId: string,
) => {
  const deleted = await database
    .delete(apikey)
    .where(and(eq(apikey.id, keyId), eq(apikey.reference_id, organizationId)))
    .returning({ id: apikey.id });
  if (deleted.length === 0) {
    throw new ApiError(404, 'NOT_FOUND', 'Resource not found.');
  }
};
