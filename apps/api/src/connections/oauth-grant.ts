import * as oauth from 'oauth4webapi';
import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { Transaction } from '../database/connection.ts';
import { connections } from '../evals/database/tables/connections.ts';
import { credentialsPayloadSchema } from './connections.schema.ts';
import type { ConnectionCipher } from './encryption.ts';
import { readCredentialsPayload } from './encryption.ts';
import { connectionChanged, denied } from './oauth-errors.ts';
import { discoverConnectionOAuth } from './oauth-discovery.ts';
import type { OAuthConnectionAuth } from './oauth-registration.ts';

export type Connection = typeof connections.$inferSelect;
export type Payload = z.infer<typeof credentialsPayloadSchema>;
type Authorization = NonNullable<Payload['authorization']>;
/**
 * A fresh tenant transaction. OAuth provider calls run between two separate
 * transactions so a slow issuer never pins the organization row or a pool
 * connection; this callback is the only way the service persists.
 */
export type Tenant = <T>(work: (tx: Transaction, org: { id: string }) => Promise<T>) => Promise<T>;
type Persist = (payload: Payload, status?: Connection['check_status']) => Promise<void>;
export type Transport = NonNullable<
  oauth.HttpRequestOptions<
    'GET' | 'POST',
    URLSearchParams | string | undefined
  >[typeof oauth.customFetch]
>;
/** What one OAuth service instance shares across its grants. */
export type OAuthDependencies = {
  cipher: ConnectionCipher;
  redirectUri: string | undefined;
  request: Transport;
  settings: { [oauth.customFetch]: Transport; signal: () => AbortSignal };
};
/** One grant operation on a connection row read by the caller. */
export type GrantRequest = { dependencies: OAuthDependencies; row: Connection; persist: Persist };
export type Grant = Awaited<ReturnType<typeof oauthGrant>>;

const clientAuthentication = (authorization: Authorization, payload: Payload) => {
  if (authorization.client_auth === 'none') {
    return oauth.None();
  }
  const secret = authorization.client_secret ?? payload.values['client_secret'];
  if (!secret) {
    throw denied();
  }
  return authorization.client_auth === 'client_secret_basic'
    ? oauth.ClientSecretBasic(secret)
    : oauth.ClientSecretPost(secret);
};
const grantParameters = (authorization: Authorization, auth: OAuthConnectionAuth) => {
  const parameters = new URLSearchParams();
  if (authorization.scopes.length) {
    parameters.set('scope', authorization.scopes.join(' '));
  }
  if (auth.resource) {
    parameters.set('resource', auth.resource);
  }
  return parameters;
};
const readAuthorization = async (
  dependencies: OAuthDependencies,
  auth: OAuthConnectionAuth,
  { payload, initialize }: { payload: Payload; initialize: boolean },
) => {
  if (initialize && !payload.authorization) {
    payload.authorization = await discoverConnectionOAuth(
      auth,
      dependencies.request,
      dependencies.redirectUri,
    );
  }
  if (!payload.authorization) {
    throw denied('CONNECTION_RECONNECT_REQUIRED');
  }
  return payload.authorization;
};

/** Decrypt the row and build the oauth4webapi client for its stored authorization. */
export const oauthGrant = async (
  dependencies: OAuthDependencies,
  row: Connection,
  initialize = false,
) => {
  if (row.status !== 'active' || row.auth.type !== 'oauth2') {
    throw denied();
  }
  const auth = row.auth;
  const payload = readCredentialsPayload(dependencies.cipher, row);
  const authorization = await readAuthorization(dependencies, auth, { payload, initialize });
  const metadata = await oauth.processDiscoveryResponse(
    new URL(authorization.issuer),
    Response.json(authorization.metadata),
  );
  const client: oauth.Client = {
    client_id: authorization.client_id,
    token_endpoint_auth_method: authorization.client_auth,
  };
  const authentication = clientAuthentication(authorization, payload);
  const parameters = grantParameters(authorization, auth);
  return { auth, metadata, client, payload, authentication, parameters };
};

const saveGrant = async (
  tx: Transaction,
  update: {
    cipher: ConnectionCipher;
    row: Connection;
    payload: Payload;
    status: Connection['check_status'];
  },
) => {
  const { cipher, row, payload, status } = update;
  const serialized = JSON.stringify(credentialsPayloadSchema.parse(payload));
  if (Buffer.byteLength(serialized) > 1024 ** 2) {
    throw denied('CONNECTION_HISTORY_FULL');
  }
  // Guard on the authorization state we read before calling the provider:
  // a replaced revision, a disabled row or rewritten credentials make this
  // zero-row update fail instead of overwriting newer data.
  const [updated] = await tx
    .update(connections)
    .set({
      ...cipher.encrypt(serialized, row.org_id, row.id, row.revision),
      check_status: status,
      checked_at: new Date(),
    })
    .where(
      and(
        eq(connections.org_id, row.org_id),
        eq(connections.id, row.id),
        eq(connections.revision, row.revision),
        eq(connections.status, row.status),
        eq(connections.encrypted_token, row.encrypted_token),
      ),
    )
    .returning({ id: connections.id });
  if (!updated) {
    throw connectionChanged();
  }
};
export const persistFor =
  (cipher: ConnectionCipher, tenant: Tenant, row: Connection): Persist =>
  async (payload, status = row.check_status) => {
    await tenant(async (tx, org) => {
      // The write stays under the caller's tenant principal; refuse a
      // transaction that resolved to a different organization.
      if (org.id !== row.org_id) {
        throw connectionChanged();
      }
      await saveGrant(tx, { cipher, row, payload, status });
    });
  };

const nextHistory = (payload: Payload, accessToken: string) => {
  const history = [
    ...new Set([
      ...payload.history,
      ...(payload.oauth?.access_token ? [payload.oauth.access_token] : []),
      accessToken,
    ]),
  ];
  if (history.length > 128) {
    throw denied('CONNECTION_HISTORY_FULL');
  }
  return history;
};
const refreshTokenField = (payload: Payload, result: oauth.TokenEndpointResponse) =>
  result.refresh_token || payload.oauth?.refresh_token
    ? { refresh_token: result.refresh_token ?? payload.oauth?.refresh_token }
    : {};
/** Keep the new access token and retain every earlier one for evidence redaction. */
export const rememberToken = (payload: Payload, result: oauth.TokenEndpointResponse) => {
  if (
    result.token_type.toLowerCase() !== 'bearer' ||
    !result.expires_in ||
    result.expires_in <= 0
  ) {
    throw denied('CONNECTION_TOKEN_UNSUPPORTED');
  }
  return credentialsPayloadSchema.parse({
    ...payload,
    history: nextHistory(payload, result.access_token),
    oauth: {
      access_token: result.access_token,
      ...refreshTokenField(payload, result),
      expires_at: Date.now() + result.expires_in * 1000,
    },
  });
};
export const storeToken = async (
  persist: Persist,
  payload: Payload,
  result: oauth.TokenEndpointResponse,
) => {
  await persist(rememberToken(payload, result), 'authorized');
  return { status: 'authorized' as const };
};
export const requestClientCredentials = async (
  settings: OAuthDependencies['settings'],
  grant: Grant,
) =>
  oauth.processClientCredentialsResponse(
    grant.metadata,
    grant.client,
    await oauth.clientCredentialsGrantRequest(
      grant.metadata,
      grant.client,
      grant.authentication,
      grant.parameters,
      settings,
    ),
  );
