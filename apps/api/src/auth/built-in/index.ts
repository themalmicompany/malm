import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { defaultKeyHasher } from '@better-auth/api-key';
import { type BetterAuthOptions, type BetterAuthPlugin, betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware, getIP } from 'better-auth/api';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { bearer, deviceAuthorization, organization } from 'better-auth/plugins';
import {
  ApiError,
  apiKeyCreatedSchema,
  apiKeyListSchema,
  newId,
  type ActorPrincipal,
} from '@malm/contracts';
import { assertRestrictedRole } from '../../database/connection.ts';
import { openDatabase } from '../../database/client.ts';
import {
  apikey,
  authSchema,
  authTables,
  organization as organizationTable,
  user,
} from './database/schema.ts';
import { CLI_CLIENT_ID, createCliTokens } from './cli-token.ts';
import { cliPlugin } from './cli.ts';
import { invitationRegisterPlugin } from './invitation-register.ts';
import { browserSession } from './browser-session.ts';
import { organizationAccess, organizationRoles } from './access.ts';
import { organizationApiKeys } from './api-key.ts';
import { apiKeyCreateBodySchema } from './api-key.schema.ts';
import {
  belongsToAnyOrganization,
  membershipRole,
  ORG_NOT_SELECTED,
  noOrganization,
  requireMembership,
} from './membership.ts';
import {
  claimSignInAttempt,
  pruneStaleLockouts,
  recordSignInFailure,
  releaseSignInAttempt,
  resetSignInFailures,
  unlockAccount as unlockAccountWith,
} from './lockout.ts';
import { signInEmailBodySchema } from './lockout.schema.ts';

export { ORG_NOT_SELECTED };

/** `last_request` is rewritten at most this often per key, so a busy key never contends on its row. */
const API_KEY_LAST_USED_INTERVAL_MS = 60_000;

/**
 * The normalized client IP the public listener resolved from its proxy
 * boundary. Fastify sets `request.ip` from the socket peer, or from
 * `X-Forwarded-For` only when that peer is the configured trusted proxy;
 * `server.ts` then overwrites any client forwarding header with that value.
 * `getIP` accepts exactly one forwarded address and normalizes IPv4-mapped
 * IPv6 to IPv4 and IPv6 to its /64, so rewriting the address cannot split or
 * bypass the key. No resolvable address is one shared bucket: it never falls
 * back to an email-only key.
 */
const lockoutClientIp = (ctx: {
  request: Request | undefined;
  headers: Headers | undefined;
  context: { options: BetterAuthOptions };
}): string => {
  const source = ctx.request ?? ctx.headers;
  return source ? (getIP(source, ctx.context.options) ?? 'unknown') : 'unknown';
};

/**
 * Better Auth field names are camelCase; the Drizzle tables use snake_case
 * properties like the rest of the repo. Every mapping below is required, and a
 * new column without one fails at the first query that touches it.
 */
const userFields = {
  emailVerified: 'email_verified',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
} as const;
const sessionFields = {
  expiresAt: 'expires_at',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  ipAddress: 'ip_address',
  userAgent: 'user_agent',
  userId: 'user_id',
} as const;
const accountFields = {
  accountId: 'account_id',
  providerId: 'provider_id',
  userId: 'user_id',
  accessToken: 'access_token',
  refreshToken: 'refresh_token',
  idToken: 'id_token',
  accessTokenExpiresAt: 'access_token_expires_at',
  refreshTokenExpiresAt: 'refresh_token_expires_at',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
} as const;
const verificationFields = {
  expiresAt: 'expires_at',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
} as const;
const organizationFields = { createdAt: 'created_at' } as const;
const memberFields = {
  organizationId: 'organization_id',
  userId: 'user_id',
  createdAt: 'created_at',
} as const;
const invitationFields = {
  organizationId: 'organization_id',
  createdAt: 'created_at',
  expiresAt: 'expires_at',
  inviterId: 'inviter_id',
} as const;
const deviceCodeFields = {
  deviceCode: 'device_code',
  userCode: 'user_code',
  userId: 'user_id',
  expiresAt: 'expires_at',
  status: 'status',
  lastPolledAt: 'last_polled_at',
  pollingInterval: 'polling_interval',
  clientId: 'client_id',
  scope: 'scope',
  organizationId: 'organization_id',
} as const;

/** One reset token, as the operator CLI captures it instead of sending mail. */
export type ResetPasswordDelivery = (data: {
  user: { id: string; email: string };
  token: string;
  url: string;
}) => Promise<void>;

export type BuiltInAuthOptions = {
  databaseUrl: string;
  secret: string;
  baseUrl: string;
  /**
   * Receives password-reset tokens. Only the operator CLI sets it; without it the
   * browser reset endpoint is disabled, because there is no mail transport.
   */
  resetPassword?: ResetPasswordDelivery;
};

/** Only the endpoints that authenticate a user, for the lockout hooks below. */
const isEmailSignIn = (path: string | undefined) => path === '/sign-in/email';

/** The request hook routes a bearer value by the `malm_` prefix, so no key may drop it. */
const isApiKeyCreate = (path: string | undefined) => path === '/api-key/create';
const hasPrefix = (body: unknown) =>
  apiKeyCreateBodySchema.safeParse(body).data?.prefix !== undefined;

const signInEmail = (body: unknown) => {
  const parsed = signInEmailBodySchema.safeParse(body);
  return parsed.success ? parsed.data.email : undefined;
};

/**
 * Better Auth ids are UUID v7 like every other server-made id. The library's
 * `uuid` setting is v4, so the generator is a function. Better Auth skips
 * origin checks when NODE_ENV=test; keep them on, because the production
 * default is enabled and a test process must not disable CSRF.
 */
export const authAdvanced = {
  disableOriginCheck: false,
  database: { generateId: () => newId() },
};

/**
 * Built-in identity is optional. It runs on its own pool so the product API role
 * never receives credentials for password hashes or session tokens.
 */
export const createBuiltInAuth = async (options: BuiltInAuthOptions) => {
  const pool = openDatabase(options.databaseUrl);
  try {
    await assertRestrictedRole(pool, 'malm_auth');
  } catch (error) {
    await pool.$client.end();
    throw error;
  }
  const database = drizzle(pool.$client, { schema: authSchema });
  const cliTokens = createCliTokens(database);

  /** The product organization row mirrors each Better Auth organization. */
  const linkOrganization = async (organization: { id: string }) => {
    await database.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('malm.org_id', ${organization.id}, true)`);
      await tx.execute(
        sql`INSERT INTO malm.organizations(id) VALUES(${organization.id}::uuid) ON CONFLICT(id) DO NOTHING`,
      );
    });
  };

  /**
   * The create hook is the fast path. A read-only transaction checks for the
   * product row first, so a request only writes when a hook failed to link it.
   * The row is RLS-protected, so the tenant setting must be in scope to see it.
   */
  const ensureProductOrganization = async (organization: { id: string }) => {
    const missing = await database.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('malm.org_id', ${organization.id}, true)`);
      const linked = await tx.execute(
        sql`SELECT id FROM malm.organizations WHERE id = ${organization.id}::uuid LIMIT 1`,
      );
      return linked.rows.length === 0;
    });
    if (missing) {
      await linkOrganization(organization);
    }
  };

  /**
   * The repair the session and CLI principal paths run after their membership
   * check: the create hook is the fast path, and a product row lost to a hook
   * failure is restored here before `inOrganization` reads it. (The API-key path
   * reads the product row anyway, so it repairs from that read.)
   */
  const relinkProductOrganization = async (organizationId: string) => {
    const [organization] = await database
      .select({ name: organizationTable.name })
      .from(organizationTable)
      .where(eq(organizationTable.id, organizationId))
      .limit(1);
    if (organization) {
      await ensureProductOrganization({ id: organizationId });
    }
    return organization?.name;
  };

  // RFC 8628 code creation and polling. The 5 s interval, 30 minute code
  // lifetime and single client id match the CLI contract; approval and issuance
  // live in `cliPlugin`, which replaces the plugin's session-token endpoints.
  const deviceFlow: BetterAuthPlugin = deviceAuthorization({
    interval: '5s',
    expiresIn: '30m',
    validateClient: (clientId: string) => clientId === CLI_CLIENT_ID,
    // The grant declares our extra column so the plugin's model returns it with
    // the consumed code; the hooks stay inert because `cli.ts` owns approval.
    grant: {
      requestSchemaFields: {},
      deviceCodeSchemaFields: { organizationId: { type: 'string', required: false } },
      // The plugin would store a caller-supplied `user_id`; only approval sets the user.
      authorizeRequest: ({ request }: { request: { user_id?: string | undefined } }) => {
        if (request.user_id !== undefined) {
          throw new APIError('BAD_REQUEST', {
            error: 'invalid_request',
            error_description: 'user_id is not accepted',
          });
        }
        return undefined;
      },
      assertSessionRedemption: () => undefined,
      getVerificationContext: () => undefined,
    },
    schema: { deviceCode: { fields: deviceCodeFields } },
  });
  const cliEndpoints: BetterAuthPlugin = cliPlugin({ database, tokens: cliTokens });

  const auth = betterAuth({
    appName: 'Malm',
    baseURL: options.baseUrl,
    secret: options.secret,
    telemetry: { enabled: false },
    advanced: authAdvanced,
    // The plugin's own exchange and approval endpoints mint a session token and
    // take no organization; `cli.ts` replaces them with org-bound CLI tokens.
    // The api-key plugin's HTTP routes are off too: key management is CLI-only,
    // through `/v1/orgs/:org/api-keys`, so no Better Auth session may create,
    // list, get, delete or update a key over HTTP. The server-side
    // `auth.api.createApiKey` still runs for the product API.
    disabledPaths: [
      '/device/token',
      '/device/approve',
      '/device/deny',
      '/api-key/create',
      '/api-key/list',
      '/api-key/get',
      '/api-key/delete',
      '/api-key/update',
    ],
    trustedOrigins: [new URL(options.baseUrl).origin],
    database: drizzleAdapter(database, { provider: 'pg', schema: authTables }),
    emailAndPassword: {
      enabled: true,
      // Built-in identity is invite-only: no public sign-up and no setting to
      // turn it on. Better Auth refuses `/sign-up/email` before any user lookup,
      // so the refusal is identical whether or not the email has an account.
      disableSignUp: true,
      // A set-password or reset link ends every older session.
      revokeSessionsOnPasswordReset: true,
      // The same reset also ends CLI logins, which are not Better Auth sessions.
      onPasswordReset: async ({ user }) => {
        await cliTokens.revokeUser(user.id);
      },
      ...(options.resetPassword ? { sendResetPassword: options.resetPassword } : {}),
    },
    user: { fields: userFields },
    session: { fields: sessionFields },
    account: {
      fields: accountFields,
      // A social identity never attaches to an existing email implicitly.
      accountLinking: { enabled: false },
    },
    verification: {
      fields: verificationFields,
      // Reset tokens are stored as SHA-256 hashes, so a database read cannot replay one.
      storeIdentifier: { default: 'plain', overrides: { 'reset-password:': 'hashed' } },
    },
    // Database storage keeps one counter across API instances; defaults apply
    // (3 sign-ins per 10 seconds) and Redis is not involved.
    rateLimit: {
      enabled: true,
      storage: 'database',
      fields: { lastRequest: 'last_request' },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (isApiKeyCreate(ctx.path) && hasPrefix(ctx.body)) {
          throw new APIError('BAD_REQUEST', {
            message: 'Organization API keys always use the malm_ prefix.',
            code: 'PREFIX_NOT_ALLOWED',
          });
        }
        if (!isEmailSignIn(ctx.path)) {
          return;
        }
        const email = signInEmail(ctx.body);
        if (email) {
          await claimSignInAttempt(database, email, lockoutClientIp(ctx));
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (!isEmailSignIn(ctx.path)) {
          return;
        }
        const email = signInEmail(ctx.body);
        if (!email) {
          return;
        }
        const clientIp = lockoutClientIp(ctx);
        if (ctx.context.newSession) {
          await resetSignInFailures(database, email, clientIp);
          return;
        }
        const returned = ctx.context.returned;
        if (returned instanceof APIError && returned.statusCode === 401) {
          await recordSignInFailure(database, email, clientIp);
          // shortcut: prunes on about 1% of failures; move to a scheduled job if the table ever matters for load.
          if (Math.random() < 0.01) {
            await pruneStaleLockouts(database);
          }
        } else if (!(returned instanceof APIError && returned.statusCode === 423)) {
          await releaseSignInAttempt(database, email, clientIp);
        }
      }),
    },
    plugins: [
      organization({
        // Only the operator CLI creates organizations. A public caller gets 403;
        // the server-side create path with `userId` still works for the operator.
        allowUserToCreateOrganization: false,
        // Better Auth gates by-ID invitation actions on a verified email for
        // serial, predictable or custom ids. Our custom generator mints UUID v7
        // invitation ids, which are opaque, so the gate is off as it was with the
        // library's default generator.
        requireEmailVerificationOnInvitation: false,
        // The defaults plus `apiKey`: owners and admins manage organization keys.
        ac: organizationAccess,
        roles: organizationRoles,
        // There is no mail transport. The hook exists but deliberately does
        // nothing: it must never log the invitation or its link.
        sendInvitationEmail: () => Promise.resolve(),
        schema: {
          organization: { fields: organizationFields },
          member: { fields: memberFields },
          invitation: { fields: invitationFields },
          session: { fields: { activeOrganizationId: 'active_organization_id' } },
        },
        organizationHooks: {
          beforeCreateOrganization: ({
            organization: draft,
          }: {
            organization: { name?: string };
          }) => {
            const name = draft.name ?? '';
            if (name.length < 1 || name.length > 120) {
              throw new APIError('BAD_REQUEST', {
                message: 'Organization names must be 1 to 120 characters.',
              });
            }
            return Promise.resolve();
          },
          afterCreateOrganization: async ({
            organization: created,
          }: {
            organization: { id: string; name: string };
          }) => {
            await linkOrganization({ id: created.id });
          },
        },
      }),
      bearer(),
      deviceFlow,
      cliEndpoints,
      organizationApiKeys(),
      invitationRegisterPlugin({ database }),
    ],
  });

  /**
   * Principal for a Better Auth session. The active organization is client
   * selectable, so membership is checked here before tenant data is read.
   */
  const resolvePrincipal = async (headers: Headers): Promise<ActorPrincipal> => {
    const session = await auth.api.getSession({ headers });
    if (!session) {
      throw new ApiError(401, 'ORG_AUTH_REQUIRED', 'Sign in to Malm.');
    }
    const organizationId = session.session.activeOrganizationId;
    if (!organizationId) {
      if (!(await belongsToAnyOrganization(database, session.user.id))) {
        throw noOrganization();
      }
      throw new ApiError(403, 'ORG_NOT_SELECTED', 'Select an organization first.');
    }
    await requireMembership(database, session.user.id, organizationId);
    const organizationName = await relinkProductOrganization(organizationId);
    return {
      actor: { kind: 'user', id: session.user.id },
      org_id: organizationId,
      ...(organizationName ? { organization_name: organizationName } : {}),
    };
  };

  /**
   * The api-key plugin is mounted with its base `BetterAuthPlugin` type so the
   * exported instance type stays within TypeScript's declaration serialization
   * limit, which hides its endpoints. This names the endpoints the product API
   * calls server-side; the guard turns an edited plugin list into a loud failure
   * instead of 401s.
   */
  const api: typeof auth.api & {
    createApiKey?: (input: {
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
  } = auth.api;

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
  const verifyApiKey = async (secret: string): Promise<ActorPrincipal> => {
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

  /** Better Auth stores several roles as one comma-separated value, e.g. `admin,member`. */
  const isAdminRole = (role: string) =>
    role.split(',').some((part) => ['owner', 'admin'].includes(part.trim()));

  /**
   * The product-API role for a built-in membership role. Owners and admins are
   * organization admins; every other role is a member, so an unexpected role in
   * `auth.member` gets the least authority.
   */
  const oauthRole = (role: string) => (isAdminRole(role) ? 'org:admin' : 'org:member');

  /**
   * Principal for a built-in CLI access token. The membership, its role and the
   * token's validity are read on every request, so a removed member, a role
   * change or a logout takes effect on the next one.
   */
  const verifyCliAccessToken = async (
    token: string,
  ): Promise<ActorPrincipal & { oauth_role: string }> => {
    const principal = await cliTokens.verifyAccessToken(token);
    const organizationName = await relinkProductOrganization(principal.org_id);
    return {
      actor: { kind: 'user', id: principal.user_id },
      org_id: principal.org_id,
      ...(organizationName ? { organization_name: organizationName } : {}),
      oauth_role: oauthRole(principal.role),
    };
  };

  /** The display identity for a built-in user; the caller omits it when the lookup fails. */
  const cliIdentity = async (userId: string) => {
    const [row] = await database
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);
    return row ? { email: row.email } : {};
  };

  /**
   * The connection OAuth callback re-checks the admin who started the flow,
   * because a role can change during the browser round trip.
   */
  const requireCliAdmin = async (organizationId: string, userId: string) => {
    const role = await membershipRole(database, userId, organizationId);
    if (!role || !isAdminRole(role)) {
      throw new ApiError(
        403,
        'ORG_ADMIN_REQUIRED',
        'An organization admin must perform this action.',
      );
    }
  };

  /**
   * Creates an organization API key through the plugin, server-side: the key
   * generation, SHA-256 hash, `malm_` prefix, `start`, `reference_id` and fixed
   * 90-day expiry are exactly what `verifyApiKey` reads, with no hand-rolled
   * hash. `userId` and `organizationId` replace the browser session the plugin's
   * own HTTP endpoint requires, and the plugin re-checks the caller's membership
   * and role. The secret is returned once here and never logged.
   */
  const createOrganizationApiKey = async (organizationId: string, userId: string, name: string) => {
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
  const listOrganizationApiKeys = async (organizationId: string) => {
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
  const revokeOrganizationApiKey = async (organizationId: string, keyId: string) => {
    const deleted = await database
      .delete(apikey)
      .where(and(eq(apikey.id, keyId), eq(apikey.reference_id, organizationId)))
      .returning({ id: apikey.id });
    if (deleted.length === 0) {
      throw new ApiError(404, 'NOT_FOUND', 'Resource not found.');
    }
  };

  return {
    auth,
    handler: (request: Request) => auth.handler(request),
    resolvePrincipal,
    /** Cookie-session identity for browser report reads. */
    browserSession: () =>
      browserSession({
        getSession: (headers) => auth.api.getSession({ headers }),
        membershipRole: (userId, orgId) => membershipRole(database, userId, orgId),
        baseUrl: options.baseUrl,
      }),
    hasOrganization: async (id: string) => {
      const rows = await database
        .select({ id: organizationTable.id })
        .from(organizationTable)
        .where(eq(organizationTable.id, id))
        .limit(1);
      return rows.length > 0;
    },
    verifyApiKey,
    verifyCliAccessToken,
    cliIdentity,
    requireCliAdmin,
    createOrganizationApiKey,
    listOrganizationApiKeys,
    revokeOrganizationApiKey,
    unlockAccount: (email: string) => unlockAccountWith(database, email),
    close: () => pool.$client.end(),
  };
};
