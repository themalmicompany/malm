# Built-in authentication

This module is Malm's identity service. It runs a Better Auth instance on the
API's public listener at `/api/auth/*` and verifies every API credential:
browser sessions, CLI login tokens and `malm_` organization API keys. Startup
fails unless `AUTH_DATABASE_URL` (the `malm_auth` role), `BETTER_AUTH_SECRET`
(at least 32 characters) and `BETTER_AUTH_URL` (the public API URL) are set.
User-facing steps are in
[Users and passwords](https://docs.malmhq.com/self-host/users-and-passwords).

## Flows

- **Accounts.** Sign-in is email and password and invite-only. There is no
  public sign-up and no public organization creation (`index.ts`). The operator
  command in `admin.ts` (`pnpm --filter @malm/api auth:admin`) creates the first
  admin and prints invitations, reset links and unlocks; there is no email.
- **Invitations.** Accepting creates the account for the invited email only
  (`invitation-register.ts`). Invitations expire after 48 hours, the plugin
  default.
- **CLI login.** `malm login` uses the RFC 8628 device grant. The user approves
  the code for one organization on `/device` (`cli.ts`, `device-page.ts`).
- **Browser pages.** `/sign-in`, `/reset-password`, `/accept-invitation`,
  `/members` and `/device` share `page-shell.ts`. Browser reports use the same
  session (`browser-session.ts`).

## Organization API keys

Owners and admins create, list and revoke keys through `/v1/orgs/:org/api-keys`
with a CLI login (`malm api-keys`). Members and API keys cannot. The routes are in
`api-key-routes.ts` and the rules in `api-key.ts`.

## Security rules

- Passwords use Better Auth's default hasher and length rules, at least 8
  characters (`index.ts`, `invitation-register.ts`).
- Reset and set-password links are single use, last one hour, are stored hashed,
  and end the user's sessions and CLI logins (`index.ts`).
- Five failed sign-ins for one email and client address within 15 minutes lock
  that pair for 15 minutes, and fifty failed sign-ins for one email across every
  client address lock the account for 15 minutes, for unknown emails too
  (`lockout.ts`). A successful sign-in clears only its own email and client
  address, not the account-wide count; the operator unlock clears both. Behind a
  self-host reverse proxy or ingress that does not forward the client address,
  every client shares the proxy's address, so the per-address lock acts per
  account. The client IP is the public listener's `request.ip`: the socket peer,
  or the address a trusted proxy forwarded, never a client-supplied header.
  IPv6 is keyed by /64.
- Rate limits are on in every environment and stored in the database; email
  sign-in allows 30 requests per minute per address (`auth-config.ts`).
- Origin checks stay on even when `NODE_ENV=test` (`index.ts`). Cookies use
  Better Auth's defaults: `HttpOnly`, `SameSite=Lax` and host-only.
- CLI access tokens last one hour and refresh tokens 30 days. Only SHA-256 hashes
  are stored, and reusing a refresh token revokes the whole login (`cli-token.ts`).
- API keys expire after 90 days, carry the `malm_` prefix and are stored as
  hashes; the secret is shown once (`api-key.ts`).
- Membership is re-read from `auth.member` on every request, so removing a
  member ends their access at once (`membership.ts`).
- Identity tables live in the `auth` schema (`database/schema.ts`). Other
  runtime roles get no access, and startup refuses an auth pool that is not
  `malm_auth` (`checkAuthRole` in `index.ts`).

## Tests

Unit tests sit next to the code: `pnpm vitest run apps/api/src/auth/built-in`.
The integration tests `tests/api/built-in-auth-*.integration.test.ts` need a
disposable PostgreSQL cluster in `MALM_TEST_DATABASE_URL` and skip without it.
