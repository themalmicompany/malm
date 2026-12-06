import { getSessionCookie } from 'better-auth/cookies';
import { ApiError } from '@malm/contracts';
export type BrowserSessionState =
  { status: 'signed-in'; user_id: string } | { status: 'signed-out'; reason: string };

/** The reason a request with no session cookie is redirected to sign in. */
export const browserSessionNoSessionReason = 'session-cookie-missing';

export type BrowserSession = {
  authenticate: (request: Request) => Promise<BrowserSessionState>;
  member: (orgId: string, userId: string) => Promise<string | null>;
  /** Where built-in sign-in sends a visitor without a session, keeping the return target. */
  signInUrl: (returnTo: string) => string;
};

const unavailable = () =>
  new ApiError(503, 'ORG_IDENTITY_UNAVAILABLE', 'Identity verification is unavailable.');

type SessionLookup = (headers: Headers) => Promise<{ user: { id: string } } | null>;

/**
 * Cookie-session identity for browser report reads, from the built-in Better
 * Auth instance. Both calls are live: the session is read from the signed cookie
 * and the membership role from `auth.member`, and every database failure is an
 * unavailable identity rather than a denial.
 */
export const browserSession = (options: {
  getSession: SessionLookup;
  membershipRole: (userId: string, orgId: string) => Promise<string | undefined>;
  baseUrl: string;
}): BrowserSession => ({
  authenticate: async (request: Request): Promise<BrowserSessionState> => {
    // No Better Auth cookie means a visitor with no session, so the route sends
    // them to sign in instead of a 404.
    if (!getSessionCookie(request)) {
      return { status: 'signed-out', reason: browserSessionNoSessionReason };
    }
    let session: Awaited<ReturnType<SessionLookup>>;
    try {
      session = await options.getSession(request.headers);
    } catch {
      throw unavailable();
    }
    if (!session) {
      return { status: 'signed-out', reason: 'session-invalid' };
    }
    return { status: 'signed-in', user_id: session.user.id };
  },
  member: async (orgId, userId) => {
    try {
      return (await options.membershipRole(userId, orgId)) ?? null;
    } catch {
      throw unavailable();
    }
  },
  signInUrl: (returnTo) => {
    const signIn = new URL('/sign-in', options.baseUrl);
    signIn.searchParams.set('redirect_url', returnTo);
    return signIn.href;
  },
});

export type BrowserReportAccess = {
  reportsOrigin: string;
  authenticate: (
    request: Request,
    orgId: string,
  ) => Promise<{ session: BrowserSession; state: BrowserSessionState } | undefined>;
  canLinkToOrganization: (orgId: string) => Promise<boolean>;
};

/**
 * Built-in cookie-session identity for browser report reads. The organization
 * ownership check runs only after authentication, so a signed-in visitor whose
 * organization is unknown to built-in identity is still refused, and a failed
 * ownership lookup is an unavailable identity rather than a denial.
 */
export const reportBrowserAccess = (options: {
  baseUrl: string;
  session: BrowserSession;
  hasOrganization: (orgId: string) => Promise<boolean>;
}): BrowserReportAccess => {
  const reportsOrigin = new URL(options.baseUrl).origin;
  return {
    reportsOrigin,
    canLinkToOrganization: async (orgId) => {
      try {
        return await options.hasOrganization(orgId);
      } catch {
        throw unavailable();
      }
    },
    authenticate: async (request, orgId) => {
      const state = await options.session.authenticate(request);
      if (state.status === 'signed-in') {
        let owned: boolean;
        try {
          owned = await options.hasOrganization(orgId);
        } catch {
          throw unavailable();
        }
        if (!owned) {
          return undefined;
        }
      }
      return { session: options.session, state };
    },
  };
};
