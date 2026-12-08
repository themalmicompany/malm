import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { betterAuth } from 'better-auth';
import { assertRestrictedRole } from '../../database/connection.ts';
import { openDatabase } from '../../database/client.ts';
import { authSchema, organization as organizationTable } from './database/schema.ts';
import { createCliTokens } from './cli-token.ts';
import { browserSession } from './browser-session.ts';
import { membershipRole, ORG_NOT_SELECTED } from './membership.ts';
import { unlockAccount as unlockAccountWith } from './lockout.ts';
import { type BuiltInAuthOptions, builtInAuthConfig } from './auth-config.ts';
import { productOrganizations } from './product-organization.ts';
import { builtInPrincipals } from './principals.ts';
import {
  apiKeyCreator,
  apiKeyVerifier,
  type CreateApiKey,
  listOrganizationApiKeys,
  revokeOrganizationApiKey,
} from './api-key-store.ts';

export { ORG_NOT_SELECTED };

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
  const { linkOrganization, ensureProductOrganization, relinkProductOrganization } =
    productOrganizations(database);

  const auth = betterAuth(builtInAuthConfig({ options, database, cliTokens, linkOrganization }));

  const principals = builtInPrincipals({
    database,
    cliTokens,
    getSession: (headers) => auth.api.getSession({ headers }),
    relinkProductOrganization,
  });

  /**
   * The api-key plugin is mounted with its base `BetterAuthPlugin` type so the
   * exported instance type stays within TypeScript's declaration serialization
   * limit, which hides its endpoints. This names the endpoints the product API
   * calls server-side; the guard turns an edited plugin list into a loud failure
   * instead of 401s.
   */
  const api: typeof auth.api & { createApiKey?: CreateApiKey } = auth.api;

  return {
    auth,
    handler: (request: Request) => auth.handler(request),
    resolvePrincipal: principals.resolvePrincipal,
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
    verifyApiKey: apiKeyVerifier(database, ensureProductOrganization),
    verifyCliAccessToken: principals.verifyCliAccessToken,
    cliIdentity: principals.cliIdentity,
    requireCliAdmin: principals.requireCliAdmin,
    createOrganizationApiKey: apiKeyCreator(api),
    listOrganizationApiKeys: (organizationId: string) =>
      listOrganizationApiKeys(database, organizationId),
    revokeOrganizationApiKey: (organizationId: string, keyId: string) =>
      revokeOrganizationApiKey(database, organizationId, keyId),
    unlockAccount: (email: string) => unlockAccountWith(database, email),
    close: () => pool.$client.end(),
  };
};
