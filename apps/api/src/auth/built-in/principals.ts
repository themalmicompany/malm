import { eq } from 'drizzle-orm';
import { ApiError, type ActorPrincipal } from '@malm/contracts';
import { type AuthDatabase, user } from './database/schema.ts';
import type { createCliTokens } from './cli-token.ts';
import {
  belongsToAnyOrganization,
  membershipRole,
  noOrganization,
  requireMembership,
} from './membership.ts';

type SessionLookup = (headers: Headers) => Promise<{
  user: { id: string };
  session: { activeOrganizationId?: string | null | undefined };
} | null>;

/** Better Auth stores several roles as one comma-separated value, e.g. `admin,member`. */
const isAdminRole = (role: string) =>
  role.split(',').some((part) => ['owner', 'admin'].includes(part.trim()));

/**
 * The product-API role for a built-in membership role. Owners and admins are
 * organization admins; every other role is a member, so an unexpected role in
 * `auth.member` gets the least authority.
 */
const oauthRole = (role: string) => (isAdminRole(role) ? 'org:admin' : 'org:member');

/** The principals the product API reads from built-in sessions and CLI tokens. */
export const builtInPrincipals = ({
  database,
  cliTokens,
  getSession,
  relinkProductOrganization,
}: {
  database: AuthDatabase;
  cliTokens: ReturnType<typeof createCliTokens>;
  getSession: SessionLookup;
  relinkProductOrganization: (organizationId: string) => Promise<string | undefined>;
}) => {
  /**
   * Principal for a Better Auth session. The active organization is client
   * selectable, so membership is checked here before tenant data is read.
   */
  const resolvePrincipal = async (headers: Headers): Promise<ActorPrincipal> => {
    const session = await getSession(headers);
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

  return { resolvePrincipal, verifyCliAccessToken, cliIdentity, requireCliAdmin };
};
