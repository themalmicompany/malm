import * as oauth from 'oauth4webapi';
import { connectionHttpsUrlSchema } from '@malm/contracts';
import { createHttpClient, readHttpBody } from '@malm/http-client';
import { resolvePublicDestination } from '@malm/http-client/public-destination';
import type { ConnectionCipher } from './encryption.ts';
import { readCredentialsPayload } from './encryption.ts';
import { beginAuthorization, finishAuthorization, type OAuthActor } from './oauth-consent.ts';
import { authorizationError, denied, OAuthTransportError } from './oauth-errors.ts';
import {
  oauthGrant,
  persistFor,
  rememberToken,
  requestClientCredentials,
  type Connection,
  type Grant,
  type GrantRequest,
  type OAuthDependencies,
  type Payload,
  type Tenant,
  type Transport,
} from './oauth-grant.ts';
import { decodeCallbackState } from './oauth-state.ts';

export type { OAuthActor } from './oauth-consent.ts';

type ProviderResponse = Awaited<ReturnType<ReturnType<typeof createHttpClient>>>;
const fetchResponse = (response: ProviderResponse, body: Uint8Array) =>
  new Response([204, 205, 304].includes(response.status) ? null : new Uint8Array(body), {
    status: response.status,
    headers: {
      'content-type': String(response.headers['content-type'] ?? 'application/json'),
      ...(response.headers['www-authenticate']
        ? { 'www-authenticate': String(response.headers['www-authenticate']) }
        : {}),
    },
  });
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
    return fetchResponse(response, await readHttpBody(response.body, 65536));
  } catch (error) {
    throw new OAuthTransportError(error);
  }
};

const coversExecution = (payload: Payload, minimumSeconds: number) =>
  (payload.oauth?.expires_at ?? 0) > Date.now() + (minimumSeconds + 15) * 1000;
const refreshGrant = async (
  settings: OAuthDependencies['settings'],
  grant: Grant,
  payload: Payload,
) => {
  const refreshToken = payload.oauth?.refresh_token;
  if (grant.auth.flow === 'client_credentials') {
    return requestClientCredentials(settings, grant);
  }
  if (!refreshToken) {
    throw denied('CONNECTION_RECONNECT_REQUIRED');
  }
  return oauth.processRefreshTokenResponse(
    grant.metadata,
    grant.client,
    await oauth.refreshTokenGrantRequest(
      grant.metadata,
      grant.client,
      grant.authentication,
      refreshToken,
      { ...settings, additionalParameters: grant.parameters },
    ),
  );
};
/** Credentials for one execution, refreshing an OAuth token that would expire during it. */
const runtimeCredentials = async (request: GrantRequest, minimumSeconds: number) => {
  const { dependencies, row } = request;
  const payload = readCredentialsPayload(dependencies.cipher, row);
  if (row.auth.type === 'static') {
    return payload;
  }
  if (payload.oauth?.access_token && coversExecution(payload, minimumSeconds)) {
    return payload;
  }
  if (payload.history.length >= 128) {
    throw denied('CONNECTION_HISTORY_FULL');
  }
  const grant = await oauthGrant(dependencies, row);
  let result: oauth.TokenEndpointResponse;
  try {
    result = await refreshGrant(dependencies.settings, grant, payload);
  } catch {
    throw denied('CONNECTION_RECONNECT_REQUIRED');
  }
  const next = rememberToken(payload, result);
  if (!coversExecution(next, minimumSeconds)) {
    throw denied('CONNECTION_TOKEN_LIFETIME');
  }
  await request.persist(next, 'authorized');
  return next;
};

export const connectionOAuth = (
  cipher: ConnectionCipher,
  redirectUri?: string,
  request: Transport = publicOAuthRequest,
) => {
  const dependencies: OAuthDependencies = {
    cipher,
    redirectUri,
    request,
    settings: { [oauth.customFetch]: request, signal: () => AbortSignal.timeout(5000) },
  };
  const grantRequest = (tenant: Tenant, row: Connection): GrantRequest => ({
    dependencies,
    row,
    persist: persistFor(cipher, tenant, row),
  });
  /** Provider HTTP runs here, between the caller's read and write transactions. */
  const start = async (tenant: Tenant, row: Connection, actor?: OAuthActor) => {
    try {
      return await beginAuthorization(grantRequest(tenant, row), actor);
    } catch (error) {
      throw authorizationError(error);
    }
  };
  const complete = async (tenant: Tenant, row: Connection, query?: URLSearchParams) => {
    try {
      return await finishAuthorization(grantRequest(tenant, row), query);
    } catch (error) {
      throw authorizationError(error);
    }
  };
  const runtime = async (tenant: Tenant, row: Connection, minimumSeconds: number) =>
    runtimeCredentials(grantRequest(tenant, row), minimumSeconds);
  const decodeState = (value: string) => decodeCallbackState(cipher, value);
  return { start, complete, runtime, decodeState };
};
