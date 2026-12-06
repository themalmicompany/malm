import { and, eq, isNull, or } from 'drizzle-orm';
import { APIError, createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import type { BetterAuthPlugin } from 'better-auth';
import { redeemDeviceCode } from 'better-auth/plugins/device-authorization';
import { ApiError } from '@malm/contracts';
import { type AuthDatabase, deviceCode } from './database/schema.ts';
import {
  deviceApprovalBodySchema,
  deviceDecisionBodySchema,
  deviceTokenBodySchema,
  refreshTokenBodySchema,
} from './cli.schema.ts';
import { CLI_CLIENT_ID, type createCliTokens } from './cli-token.ts';
import { requireMembership } from './membership.ts';

/**
 * CLI device-grant endpoints on top of the official `deviceAuthorization()`
 * plugin: approval with one organization choice, the token exchange, rotation
 * and logout. The plugin keeps code creation and polling; its session-token
 * endpoints are disabled in `index.ts`, so these are the only exchange paths.
 */
type CliDependencies = {
  database: AuthDatabase;
  tokens: ReturnType<typeof createCliTokens>;
};

/** User codes are typed by hand; the default alphabet is upper-case alphanumeric. */
const normalizeUserCode = (userCode: string) =>
  userCode.replace(/[^a-zA-Z0-9]/gu, '').toUpperCase();

const badRequest = (error: string, description: string) =>
  new APIError('BAD_REQUEST', { error, error_description: description });

const invalidUserCode = () => badRequest('invalid_request', 'Invalid user code');
const expiredUserCode = () => badRequest('expired_token', 'User code has expired');
const alreadyProcessed = () => badRequest('invalid_request', 'Device code already processed');
const notClaimed = () =>
  badRequest('invalid_request', 'Open the device page for this code before deciding');
const accessDenied = () =>
  new APIError('FORBIDDEN', {
    error: 'access_denied',
    error_description: 'You are not authorized to use this device code',
  });
export const cliPlugin = ({ database, tokens }: CliDependencies): BetterAuthPlugin => {
  /** Turns the shared membership answer into an endpoint error the CLI can read. */
  const assertMembership = async (userId: string, organizationId: string) => {
    try {
      await requireMembership(database, userId, organizationId);
    } catch (error) {
      if (error instanceof ApiError) {
        throw new APIError(error.status === 403 ? 'FORBIDDEN' : 'BAD_REQUEST', {
          error: error.code,
          error_description: error.message,
        });
      }
      throw error;
    }
  };

  const loadUserCode = async (userCode: string) => {
    const [record] = await database
      .select({
        id: deviceCode.id,
        user_id: deviceCode.user_id,
        status: deviceCode.status,
        expires_at: deviceCode.expires_at,
      })
      .from(deviceCode)
      .where(eq(deviceCode.user_code, normalizeUserCode(userCode)))
      .limit(1);
    if (!record) {
      throw invalidUserCode();
    }
    if (record.expires_at.getTime() <= Date.now()) {
      throw expiredUserCode();
    }
    if (record.status !== 'pending') {
      throw alreadyProcessed();
    }
    return record;
  };

  /**
   * Claims a pending code for the deciding user and records the decision in one
   * conditional update, so a concurrent claim or decision cannot be overwritten.
   */
  const decide = async (
    userCode: string,
    userId: string,
    status: 'approved' | 'denied',
    organizationId?: string,
  ) => {
    const record = await loadUserCode(userCode);
    if (record.user_id !== null && record.user_id !== userId) {
      throw accessDenied();
    }
    const updated = await database
      .update(deviceCode)
      .set({
        status,
        user_id: userId,
        ...(organizationId ? { organization_id: organizationId } : {}),
      })
      .where(
        and(
          eq(deviceCode.id, record.id),
          eq(deviceCode.status, 'pending'),
          or(isNull(deviceCode.user_id), eq(deviceCode.user_id, userId)),
        ),
      )
      .returning({ id: deviceCode.id });
    if (updated.length === 0) {
      const [current] = await database
        .select({ user_id: deviceCode.user_id })
        .from(deviceCode)
        .where(eq(deviceCode.id, record.id))
        .limit(1);
      if (current && current.user_id !== userId) {
        throw accessDenied();
      }
      throw alreadyProcessed();
    }
  };

  return {
    id: 'malm-cli',
    // Approval and denial claim codes like the plugin's `GET /device`, so they share
    // its guess limit: 5 per code lifetime per client address.
    rateLimit: [
      {
        pathMatcher: (path) => path === '/cli/device/approve' || path === '/cli/device/deny',
        window: 30 * 60,
        max: 5,
      },
    ],
    endpoints: {
      /** Approves a pending code for one organization the signed-in user belongs to. */
      approveDevice: createAuthEndpoint(
        '/cli/device/approve',
        {
          method: 'POST',
          body: deviceApprovalBodySchema,
          use: [sessionMiddleware],
          requireHeaders: true,
        },
        async (ctx) => {
          const userId = ctx.context.session.user.id;
          await assertMembership(userId, ctx.body.organizationId);
          await decide(ctx.body.userCode, userId, 'approved', ctx.body.organizationId);
          return ctx.json({
            user_code: normalizeUserCode(ctx.body.userCode),
            status: 'approved',
            organization_id: ctx.body.organizationId,
          });
        },
      ),

      /** Denies a pending code; polling then answers `access_denied`. */
      denyDevice: createAuthEndpoint(
        '/cli/device/deny',
        {
          method: 'POST',
          body: deviceDecisionBodySchema,
          use: [sessionMiddleware],
          requireHeaders: true,
        },
        async (ctx) => {
          const userId = ctx.context.session.user.id;
          const record = await loadUserCode(ctx.body.userCode);
          if (record.user_id === null) {
            throw notClaimed();
          }
          if (record.user_id !== userId) {
            throw accessDenied();
          }
          await decide(ctx.body.userCode, userId, 'denied');
          return ctx.json({ user_code: normalizeUserCode(ctx.body.userCode), status: 'denied' });
        },
      ),

      /** RFC 8628 token exchange: the approved code becomes our access and refresh pair. */
      exchangeDeviceCode: createAuthEndpoint(
        '/cli/token',
        { method: 'POST', body: deviceTokenBodySchema },
        async (ctx) => {
          if (ctx.body.client_id !== CLI_CLIENT_ID) {
            throw new APIError('BAD_REQUEST', {
              error: 'invalid_client',
              error_description: 'Invalid client ID',
            });
          }
          const { claimedDeviceCode, redemptionContext } = await redeemDeviceCode<
            { organizationId?: string },
            undefined,
            { organizationId: string }
          >({
            ctx,
            deviceCode: ctx.body.device_code,
            authorizeRedemption: (record) => {
              if (record.clientId !== CLI_CLIENT_ID) {
                throw badRequest('invalid_grant', 'Client ID mismatch');
              }
              return {
                ownershipWhere: { field: 'clientId', value: CLI_CLIENT_ID },
                context: undefined,
              };
            },
            // Runs before the single-use claim, so a refused membership does not
            // consume the code.
            prepareRedemption: async (record) => {
              const organizationId = record.organizationId;
              if (!record.userId || !organizationId) {
                throw badRequest(
                  'invalid_grant',
                  'The device approval did not choose an organization.',
                );
              }
              try {
                await requireMembership(database, record.userId, organizationId);
              } catch (error) {
                if (error instanceof ApiError) {
                  throw badRequest('access_denied', error.message);
                }
                throw error;
              }
              return { organizationId };
            },
          });
          const pair = await tokens.issueFamily({
            userId: claimedDeviceCode.userId,
            organizationId: redemptionContext.organizationId,
          });
          ctx.setHeader('Cache-Control', 'no-store');
          ctx.setHeader('Pragma', 'no-cache');
          return ctx.json(pair);
        },
      ),

      /** Rotates the refresh token; a reused token revokes the family and is refused. */
      refreshToken: createAuthEndpoint(
        '/cli/token/refresh',
        { method: 'POST', body: refreshTokenBodySchema },
        async (ctx) => {
          const pair = await tokens.rotate(ctx.body.refresh_token);
          ctx.setHeader('Cache-Control', 'no-store');
          ctx.setHeader('Pragma', 'no-cache');
          return ctx.json(pair);
        },
      ),

      /** Ends the family; the newest access token stops verifying too. */
      logout: createAuthEndpoint(
        '/cli/logout',
        { method: 'POST', body: refreshTokenBodySchema },
        async (ctx) => {
          await tokens.revoke(ctx.body.refresh_token);
          return ctx.json({ success: true });
        },
      ),
    },
  };
};
