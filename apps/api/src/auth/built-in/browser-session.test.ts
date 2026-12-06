import { expect, test, vi } from 'vitest';
import { browserSession, browserSessionNoSessionReason } from './browser-session.ts';

const baseUrl = 'http://127.0.0.1:3100';
const request = (cookie?: string) =>
  new Request('https://reports.example.test/orgs/org_1/reports/rev_1', {
    headers: cookie ? { cookie } : {},
  });
const sessionCookie = '__Secure-better-auth.session_token=signed-value';

const session = (
  options: {
    getSession?: (headers: Headers) => Promise<{ user: { id: string } } | null>;
    membershipRole?: (userId: string, orgId: string) => Promise<string | undefined>;
  } = {},
) => {
  const getSession = vi.fn(
    options.getSession ?? (() => Promise.resolve({ user: { id: 'user_a' } })),
  );
  const membershipRole = vi.fn(options.membershipRole ?? (() => Promise.resolve('member')));
  return {
    getSession,
    membershipRole,
    browser: browserSession({ getSession, membershipRole, baseUrl }),
  };
};

test('a request without a Better Auth cookie is signed out for the sign-in redirect', async () => {
  const { browser, getSession } = session();

  expect(await browser.authenticate(request())).toStrictEqual({
    status: 'signed-out',
    reason: browserSessionNoSessionReason,
  });
  expect(await browser.authenticate(request('unrelated-session=fixture'))).toStrictEqual({
    status: 'signed-out',
    reason: browserSessionNoSessionReason,
  });
  expect(getSession).not.toHaveBeenCalled();
});

test('an invalid or expired Better Auth cookie stays signed out without the redirect reason', async () => {
  const { browser } = session({ getSession: () => Promise.resolve(null) });

  expect(await browser.authenticate(request(sessionCookie))).toStrictEqual({
    status: 'signed-out',
    reason: 'session-invalid',
  });
});

test('a valid Better Auth cookie resolves the signed-in user', async () => {
  const { browser, getSession } = session();

  expect(await browser.authenticate(request(sessionCookie))).toStrictEqual({
    status: 'signed-in',
    user_id: 'user_a',
  });
  expect(getSession).toHaveBeenCalledOnce();
  expect(
    getSession.mock.calls[0]?.[0] ? Object.fromEntries(getSession.mock.calls[0][0]) : {},
  ).toStrictEqual({ cookie: sessionCookie });
});

test('an auth database failure is ORG_IDENTITY_UNAVAILABLE, never a denial', async () => {
  const { browser } = session({
    getSession: () => Promise.reject(new Error('connection refused')),
  });

  await expect(browser.authenticate(request(sessionCookie))).rejects.toMatchObject({
    status: 503,
    code: 'ORG_IDENTITY_UNAVAILABLE',
  });
});

test('membership is the live role in the organization, and a database failure is unavailable', async () => {
  const role = session({ membershipRole: () => Promise.resolve('owner') }).browser;
  const absent = session({ membershipRole: () => Promise.resolve(undefined) }).browser;
  const broken = session({
    membershipRole: () => Promise.reject(new Error('connection refused')),
  }).browser;

  expect(await role.member('org_1', 'user_a')).toBe('owner');
  expect(await absent.member('org_1', 'user_a')).toBeNull();
  await expect(broken.member('org_1', 'user_a')).rejects.toMatchObject({
    status: 503,
    code: 'ORG_IDENTITY_UNAVAILABLE',
  });
});

test('the sign-in URL returns to the report through the API origin', () => {
  const { browser } = session();
  const returnTo = 'https://reports.example.test/orgs/org_1/reports/rev_1';

  expect(new URL(browser.signInUrl(returnTo))).toStrictEqual(
    new URL(`http://127.0.0.1:3100/sign-in?redirect_url=${encodeURIComponent(returnTo)}`),
  );
});
