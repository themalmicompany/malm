import type { BetterAuthOptions } from 'better-auth';
import { APIError, createAuthMiddleware, getIP } from 'better-auth/api';
import type { AuthDatabase } from './database/schema.ts';
import { apiKeyCreateBodySchema } from './api-key.schema.ts';
import {
  claimSignInAttempt,
  pruneStaleLockouts,
  recordSignInFailure,
  releaseSignInAttempt,
  resetSignInFailures,
} from './lockout.ts';
import { signInEmailBodySchema } from './lockout.schema.ts';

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

const recordFailure = async (database: AuthDatabase, email: string, clientIp: string) => {
  await recordSignInFailure(database, email, clientIp);
  // shortcut: prunes on about 1% of failures; move to a scheduled job if the table ever matters for load.
  if (Math.random() < 0.01) {
    await pruneStaleLockouts(database);
  }
};

/** The `malm_` prefix guard and the sign-in lockout around `/sign-in/email`. */
export const authHooks = (database: AuthDatabase) => ({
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
      await recordFailure(database, email, clientIp);
    } else if (!(returned instanceof APIError && returned.statusCode === 423)) {
      await releaseSignInAttempt(database, email, clientIp);
    }
  }),
});
