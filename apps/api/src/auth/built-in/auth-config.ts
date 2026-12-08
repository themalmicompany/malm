import type { BetterAuthOptions } from 'better-auth';
import { bearer, organization } from 'better-auth/plugins';
import { APIError } from 'better-auth/api';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { newId } from '@malm/contracts';
import { type AuthDatabase, authTables } from './database/schema.ts';
import {
  accountFields,
  invitationFields,
  memberFields,
  organizationFields,
  sessionFields,
  userFields,
  verificationFields,
} from './auth-fields.ts';
import type { createCliTokens } from './cli-token.ts';
import { cliPlugin } from './cli.ts';
import { deviceFlow } from './device-flow.ts';
import { invitationRegisterPlugin } from './invitation-register.ts';
import { organizationAccess, organizationRoles } from './access.ts';
import { organizationApiKeys } from './api-key.ts';
import { authHooks } from './auth-hooks.ts';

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

const organizationPlugin = (linkOrganization: (organization: { id: string }) => Promise<void>) =>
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
      beforeCreateOrganization: ({ organization: draft }: { organization: { name?: string } }) => {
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
  });

/** The Better Auth options for the built-in identity instance. */
export const builtInAuthConfig = ({
  options,
  database,
  cliTokens,
  linkOrganization,
}: {
  options: BuiltInAuthOptions;
  database: AuthDatabase;
  cliTokens: ReturnType<typeof createCliTokens>;
  linkOrganization: (organization: { id: string }) => Promise<void>;
}) =>
  ({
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
    // One database counter across API instances. Users behind one address share the
    // sign-in budget, so allow 30 per minute; the per-email lockout stops guessing.
    rateLimit: {
      enabled: true,
      storage: 'database',
      fields: { lastRequest: 'last_request' },
      customRules: { '/sign-in/email': { window: 60, max: 30 } },
    },
    hooks: authHooks(database),
    plugins: [
      organizationPlugin(linkOrganization),
      bearer(),
      deviceFlow(),
      cliPlugin({ database, tokens: cliTokens }),
      organizationApiKeys(),
      invitationRegisterPlugin({ database }),
    ],
  }) satisfies BetterAuthOptions;
