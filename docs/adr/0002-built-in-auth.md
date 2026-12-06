# 2. Use built-in authentication instead of a hosted identity provider

**Status:** accepted, November 2026

## Context

Malm signed users in through a hosted identity service. A self-hosted install
then needed an account and keys with that third party before it could run, and
the CLI had to talk to that service directly.

## Decision

Users, organizations, memberships, roles, invitations, sessions and API keys live in
Malm's own Postgres database, through Better Auth (pinned) in a separate `auth`
schema. Specifically:

- Email and password is the only sign-in method for now. GitHub and Google login
  come later.
- The first admin comes from configuration or `malm admin create`.
- Without SMTP, an operator creates invite and password-reset links from the CLI.
- The CLI signs in against the Malm server itself, with PKCE or the device flow.
- SSO comes later, through an OIDC/SAML plugin.

The hosted service Malm Cloud ran on is removed once its users have moved over.

## Consequences

- A self-hosted install needs no third-party account to sign anyone in.
- Malm now owns security work it previously delegated: lockout, rate limits that
  work across instances, CSRF protection and session expiry.
- Organization API keys are hashed at rest.
