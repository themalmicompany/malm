import * as oauth from 'oauth4webapi';
import { and, eq } from 'drizzle-orm';
import type { Transaction } from '../database/connection.ts';
import { ApiError, connectionHttpsUrlSchema, type ApiErrorCode } from '@malm/contracts';
import { createHttpClient, readHttpBody } from '@malm/http-client';
import { resolvePublicDestination } from '@malm/http-client/public-destination';
import { connections } from '../evals/database/tables/connections.ts';
import {
  credentialsPayloadSchema,
  oauthStateSchema,
  oauthWireStateSchema,
} from './connections.schema.ts';
import type { ConnectionCipher } from './encryption.ts';
import { readCredentialsPayload } from './encryption.ts';
import { ZodError, type z } from 'zod';
import { discoverConnectionOAuth } from './oauth-discovery.ts';

type Connection = typeof connections.$inferSelect;
type Payload = z.infer<typeof credentialsPayloadSchema>;
/** The built-in user id of whoever started a browser authorization. */
export type OAuthActor = { id: string };
/**
 * A fresh tenant transaction. OAuth provider calls run between two separate
 * transactions so a slow issuer never pins the organization row or a pool
 * connection; this callback is the only way the service persists.
 */
type Tenant = <T>(work: (tx: Transaction, org: { id: string }) => Promise<T>) => Promise<T>;
type Persist = (payload: Payload, status?: Connection['check_status']) => Promise<void>;
type Transport = NonNullable<
  oauth.HttpRequestOptions<
    'GET' | 'POST',
    URLSearchParams | string | undefined
  >[typeof oauth.customFetch]
>;
const authorizationErrors = {
  CONNECTION_TOKEN_LIFETIME:
    'The access token cannot cover this execution timeout plus 15 seconds. Use a grant with a longer lifetime or a shorter execution. No eval was replayed.',
  CONNECTION_HISTORY_FULL:
    'This connection reached its retained-token allowance. Explicitly replace, authorize and rebind future evals; the retained tokens still redact evidence.',
  CONNECTION_TOKEN_UNSUPPORTED:
    'This connection requires a Bearer access token with a positive expires_in. Proof-of-possession and tokens without an expiry are not supported.',
  CONNECTION_RECONNECT_REQUIRED:
    'The OAuth grant could not be refreshed. Reconnect with malm connections replace NAME, then malm connections authorize NAME --poll, and refresh future eval pins with malm eval setup. No eval was replayed.',
  CONNECTION_CONSENT_EXPIRED:
    'No live consent session remains. Read connection metadata; start authorization again only if not already authorized. No eval was started.',
  CONNECTION_REPLACE_REQUIRED:
    'This connection already holds an OAuth grant. Explicitly replace it before requesting new consent; existing pins then require synchronization.',
} satisfies Partial<Record<ApiErrorCode, string>>;
const denied = (
  code:
    | 'CONNECTION_AUTHORIZATION_FAILED'
    | keyof typeof authorizationErrors = 'CONNECTION_AUTHORIZATION_FAILED',
) =>
  new ApiError(
    409,
    code,
    code === 'CONNECTION_AUTHORIZATION_FAILED'
      ? 'Connection authorization failed. Check issuer, registered client, scopes and consent. No eval was replayed.'
      : authorizationErrors[code],
  );
const connectionChanged = () =>
  new ApiError(
    409,
    'CONNECTION_CHANGED',
    'The connection revision or authorization state changed. Read metadata before retrying.',
  );
/**
 * A provider request failed before a usable response: destination policy, DNS,
 * timeout, abort, socket error or an unreadable body. These are authorization
 * failures the user can act on; every other failure is a bug and propagates.
 */
class OAuthTransportError extends Error {
  constructor(cause: unknown) {
    super('OAuth provider request failed.', { cause });
    this.name = 'OAuthTransportError';
  }
}
const authorizationError = (error: unknown) => {
  if (error instanceof ApiError) {
    return error;
  }
  if (
    error instanceof OAuthTransportError ||
    // Inside start/complete every schema parse checks provider data (metadata,
    // device and token responses), so a parse failure is the provider's fault.
    error instanceof ZodError ||
    error instanceof oauth.OperationProcessingError ||
    error instanceof oauth.UnsupportedOperationError ||
    error instanceof oauth.ResponseBodyError ||
    error instanceof oauth.AuthorizationResponseError ||
    error instanceof oauth.WWWAuthenticateChallengeError
  ) {
    return denied();
  }
  return error;
};

/** Discovery and token endpoints are customer input: resolve public IPs and pin every connection. */
export const publicOAuthRequest: Transport = async (input, options) => {
  const url = new URL(input);
  connectionHttpsUrlSchema.parse(url.href);
  const signal = AbortSignal.any([
    AbortSignal.timeout(5000),
    ...(options.signal ? [options.signal] : []),
  ]);
  try {
    const destination = await resolvePublicDestination(url, signal);
    const requestHeaders = Object.fromEntries(new Headers(options.headers).entries());
    const response = await createHttpClient(
      url.origin,
      undefined,
      destination,
    )(url.pathname + url.search, {
      method: options.method === 'POST' ? 'POST' : 'GET',
      headers: requestHeaders,
      ...(options.body ? { body: String(options.body) } : {}),
      signal,
      timeoutMs: 5000,
    });
    const body = await readHttpBody(response.body, 65536);
    return new Response([204, 205, 304].includes(response.status) ? null : new Uint8Array(body), {
      status: response.status,
      headers: {
        'content-type': String(response.headers['content-type'] ?? 'application/json'),
        ...(response.headers['www-authenticate']
          ? { 'www-authenticate': String(response.headers['www-authenticate']) }
          : {}),
      },
    });
  } catch (error) {
    throw new OAuthTransportError(error);
  }
};
export const connectionOAuth = (
  cipher: ConnectionCipher,
  redirectUri?: string,
  request: Transport = publicOAuthRequest,
) => {
  const settings = { [oauth.customFetch]: request, signal: () => AbortSignal.timeout(5000) };
  const context = async (row: Connection, initialize = false) => {
    if (row.status !== 'active' || row.auth.type !== 'oauth2') {
      throw denied();
    }
    const auth = row.auth;
    const payload = readCredentialsPayload(cipher, row);
    if (initialize && !payload.authorization) {
      payload.authorization = await discoverConnectionOAuth(auth, request, redirectUri);
    }
    const authorization = payload.authorization;
    if (!authorization) {
      throw denied('CONNECTION_RECONNECT_REQUIRED');
    }
    const metadata = await oauth.processDiscoveryResponse(
      new URL(authorization.issuer),
      Response.json(authorization.metadata),
    );
    const client: oauth.Client = {
      client_id: authorization.client_id,
      token_endpoint_auth_method: authorization.client_auth,
    };
    const secret = authorization.client_secret ?? payload.values['client_secret'];
    const authentication =
      authorization.client_auth === 'none'
        ? oauth.None()
        : secret
          ? authorization.client_auth === 'client_secret_basic'
            ? oauth.ClientSecretBasic(secret)
            : oauth.ClientSecretPost(secret)
          : null;
    if (!authentication) {
      throw denied();
    }
    const parameters = new URLSearchParams();
    if (authorization.scopes.length) {
      parameters.set('scope', authorization.scopes.join(' '));
    }
    if (auth.resource) {
      parameters.set('resource', auth.resource);
    }
    return { auth, metadata, client, payload, authentication, parameters };
  };
  const save = async (
    tx: Transaction,
    row: Connection,
    payload: Payload,
    status = row.check_status,
  ) => {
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
  const persistFor =
    (tenant: Tenant, row: Connection): Persist =>
    async (payload, status) => {
      await tenant(async (tx, org) => {
        // The write stays under the caller's tenant principal; refuse a
        // transaction that resolved to a different organization.
        if (org.id !== row.org_id) {
          throw connectionChanged();
        }
        await save(tx, row, payload, status);
      });
    };
  const remember = (payload: Payload, result: oauth.TokenEndpointResponse) => {
    if (
      result.token_type.toLowerCase() !== 'bearer' ||
      !result.expires_in ||
      result.expires_in <= 0
    ) {
      throw denied('CONNECTION_TOKEN_UNSUPPORTED');
    }
    const history = [
      ...new Set([
        ...payload.history,
        ...(payload.oauth?.access_token ? [payload.oauth.access_token] : []),
        result.access_token,
      ]),
    ];
    if (history.length > 128) {
      throw denied('CONNECTION_HISTORY_FULL');
    }
    return credentialsPayloadSchema.parse({
      ...payload,
      history,
      oauth: {
        access_token: result.access_token,
        ...(result.refresh_token || payload.oauth?.refresh_token
          ? { refresh_token: result.refresh_token ?? payload.oauth?.refresh_token }
          : {}),
        expires_at: Date.now() + result.expires_in * 1000,
      },
    });
  };
  const begin = async (persist: Persist, row: Connection, actor?: OAuthActor) => {
    const { auth, metadata, client, authentication, payload, parameters } = await context(
      row,
      true,
    );
    // Reauthorizing a delivered grant requires an explicit credential replacement.
    if (payload.oauth?.access_token) {
      throw denied('CONNECTION_REPLACE_REQUIRED');
    }
    if (auth.flow === 'client_credentials') {
      const result = await oauth.processClientCredentialsResponse(
        metadata,
        client,
        await oauth.clientCredentialsGrantRequest(
          metadata,
          client,
          authentication,
          parameters,
          settings,
        ),
      );
      await persist(remember(payload, result), 'authorized');
      return { status: 'authorized' as const };
    }
    if (auth.flow === 'device_code') {
      const result = await oauth.processDeviceAuthorizationResponse(
        metadata,
        client,
        await oauth.deviceAuthorizationRequest(
          metadata,
          client,
          authentication,
          parameters,
          settings,
        ),
      );
      const interval = Math.max(1, result.interval ?? 5),
        expires = Date.now() + Math.min(result.expires_in, 900) * 1000;
      const uri = connectionHttpsUrlSchema.parse(
        result.verification_uri_complete ?? result.verification_uri,
      );
      await persist({
        ...payload,
        oauth: {
          session: {
            device_code: result.device_code,
            expires_at: expires,
            interval_seconds: interval,
            next_poll_at: Date.now() + interval * 1000,
          },
        },
      });
      return {
        status: 'pending' as const,
        verification_uri: uri,
        user_code: result.user_code,
        interval_seconds: interval,
        expires_at: new Date(expires).toISOString(),
      };
    }
    if (!redirectUri || !metadata.authorization_endpoint) {
      throw new ApiError(
        503,
        'CONNECTION_OAUTH_CALLBACK_UNAVAILABLE',
        'The operator must configure the registered HTTPS OAuth callback URL before browser authorization.',
      );
    }
    const expires = Date.now() + 600000,
      verifier = oauth.generateRandomCodeVerifier();
    const state = Buffer.from(
      JSON.stringify(
        cipher.encrypt(
          JSON.stringify({
            org_id: row.org_id,
            ...(actor ? { built_in_user_id: actor.id } : {}),
            id: row.id,
            revision: row.revision,
            nonce: oauth.generateRandomState(),
            expires_at: expires,
          }),
          'oauth',
          'callback',
          1,
        ),
      ),
    ).toString('base64url');
    const url = new URL(metadata.authorization_endpoint);
    for (const [key, value] of parameters) {
      url.searchParams.set(key, value);
    }
    for (const [key, value] of Object.entries({
      client_id: client.client_id,
      response_type: 'code',
      redirect_uri: redirectUri,
      state,
      code_challenge: await oauth.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
    })) {
      url.searchParams.set(key, value);
    }
    await persist({
      ...payload,
      oauth: { session: { state, verifier, expires_at: expires } },
    });
    return {
      status: 'pending' as const,
      authorization_url: url.href,
      expires_at: new Date(expires).toISOString(),
    };
  };
  const finish = async (persist: Persist, row: Connection, query?: URLSearchParams) => {
    const retained = readCredentialsPayload(cipher, row);
    if (row.status !== 'active' || row.auth.type !== 'oauth2') {
      throw denied();
    }
    if (!query && retained.oauth?.access_token) {
      return { status: 'authorized' as const };
    }
    const session = retained.oauth?.session;
    if (!session || session.expires_at < Date.now()) {
      throw denied('CONNECTION_CONSENT_EXPIRED');
    }
    if (
      row.auth.flow === 'device_code' &&
      (!session.device_code || Date.now() < (session.next_poll_at ?? 0))
    ) {
      return { status: 'pending' as const, interval_seconds: session.interval_seconds ?? 5 };
    }
    const { auth, metadata, client, authentication, payload, parameters } = await context(row);
    let result: oauth.TokenEndpointResponse;
    if (auth.flow === 'device_code') {
      if (!session.device_code) {
        throw denied();
      }
      try {
        result = await oauth.processDeviceCodeResponse(
          metadata,
          client,
          await oauth.deviceCodeGrantRequest(
            metadata,
            client,
            authentication,
            session.device_code,
            { ...settings, additionalParameters: parameters },
          ),
        );
      } catch (error) {
        if (
          error instanceof oauth.ResponseBodyError &&
          ['authorization_pending', 'slow_down'].includes(error.error)
        ) {
          const interval = (session.interval_seconds ?? 5) + (error.error === 'slow_down' ? 5 : 0);
          await persist({
            ...payload,
            oauth: {
              session: {
                ...session,
                interval_seconds: interval,
                next_poll_at: Date.now() + interval * 1000,
              },
            },
          });
          return { status: 'pending' as const, interval_seconds: interval };
        }
        throw denied();
      }
    } else {
      if (!query || !session.state || !session.verifier || !redirectUri) {
        throw denied();
      }
      if (query.has('iss') && query.get('iss') !== metadata.issuer) {
        throw denied();
      }
      const response = oauth.validateAuthResponse(metadata, client, query, session.state);
      result = await oauth.processAuthorizationCodeResponse(
        metadata,
        client,
        await oauth.authorizationCodeGrantRequest(
          metadata,
          client,
          authentication,
          response,
          redirectUri,
          session.verifier,
          { ...settings, additionalParameters: parameters },
        ),
      );
    }
    await persist(remember(payload, result), 'authorized');
    return { status: 'authorized' as const };
  };
  const runtime = async (tenant: Tenant, row: Connection, minimumSeconds: number) => {
    const payload = readCredentialsPayload(cipher, row);
    if (row.auth.type === 'static') {
      return payload;
    }
    if (
      payload.oauth?.access_token &&
      (payload.oauth.expires_at ?? 0) > Date.now() + (minimumSeconds + 15) * 1000
    ) {
      return payload;
    }
    if (payload.history.length >= 128) {
      throw denied('CONNECTION_HISTORY_FULL');
    }
    const { metadata, client, authentication, parameters } = await context(row);
    let result: oauth.TokenEndpointResponse;
    try {
      result =
        row.auth.flow === 'client_credentials'
          ? await oauth.processClientCredentialsResponse(
              metadata,
              client,
              await oauth.clientCredentialsGrantRequest(
                metadata,
                client,
                authentication,
                parameters,
                settings,
              ),
            )
          : payload.oauth?.refresh_token
            ? await oauth.processRefreshTokenResponse(
                metadata,
                client,
                await oauth.refreshTokenGrantRequest(
                  metadata,
                  client,
                  authentication,
                  payload.oauth.refresh_token,
                  { ...settings, additionalParameters: parameters },
                ),
              )
            : (() => {
                throw denied('CONNECTION_RECONNECT_REQUIRED');
              })();
    } catch {
      throw denied('CONNECTION_RECONNECT_REQUIRED');
    }
    const next = remember(payload, result);
    if ((next.oauth?.expires_at ?? 0) <= Date.now() + (minimumSeconds + 15) * 1000) {
      throw denied('CONNECTION_TOKEN_LIFETIME');
    }
    await persistFor(tenant, row)(next, 'authorized');
    return next;
  };
  const decodeState = (value: string) => {
    if (value.length > 16384) {
      throw denied();
    }
    const wire = oauthWireStateSchema.parse(
      JSON.parse(Buffer.from(value, 'base64url').toString('utf8')),
    );
    const state = (() => {
      try {
        const plaintext = cipher.decrypt({ ...wire, org_id: 'oauth', id: 'callback', revision: 1 });
        return oauthStateSchema.parse(JSON.parse(plaintext));
      } catch (error) {
        // decrypt maps every failure, including a tampered auth tag, to
        // CONNECTION_KEY_UNAVAILABLE; only a parse failure is a denial.
        if (error instanceof ApiError) {
          throw error;
        }
        throw denied();
      }
    })();
    if (state.expires_at < Date.now()) {
      throw denied('CONNECTION_CONSENT_EXPIRED');
    }
    return state;
  };
  /** Provider HTTP runs here, between the caller's read and write transactions. */
  const start = async (tenant: Tenant, row: Connection, actor?: OAuthActor) => {
    try {
      return await begin(persistFor(tenant, row), row, actor);
    } catch (error) {
      throw authorizationError(error);
    }
  };
  const complete = async (tenant: Tenant, row: Connection, query?: URLSearchParams) => {
    try {
      return await finish(persistFor(tenant, row), row, query);
    } catch (error) {
      throw authorizationError(error);
    }
  };
  return { start, complete, runtime, decodeState };
};
