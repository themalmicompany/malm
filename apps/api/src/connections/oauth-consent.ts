import * as oauth from 'oauth4webapi';
import { ApiError, connectionHttpsUrlSchema } from '@malm/contracts';
import { readCredentialsPayload } from './encryption.ts';
import { denied } from './oauth-errors.ts';
import {
  oauthGrant,
  requestClientCredentials,
  storeToken,
  type Grant,
  type GrantRequest,
  type Payload,
} from './oauth-grant.ts';
import { sealCallbackState } from './oauth-state.ts';

/** The built-in user id of whoever started a browser authorization. */
export type OAuthActor = { id: string };
type Session = NonNullable<NonNullable<Payload['oauth']>['session']>;

const startDeviceAuthorization = async ({ dependencies, persist }: GrantRequest, grant: Grant) => {
  const { metadata, client, authentication, parameters, payload } = grant;
  const result = await oauth.processDeviceAuthorizationResponse(
    metadata,
    client,
    await oauth.deviceAuthorizationRequest(
      metadata,
      client,
      authentication,
      parameters,
      dependencies.settings,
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
};

const authorizationUrl = async (
  endpoint: string,
  grant: Grant,
  request: { redirectUri: string; state: string; verifier: string },
) => {
  const url = new URL(endpoint);
  for (const [key, value] of grant.parameters) {
    url.searchParams.set(key, value);
  }
  for (const [key, value] of Object.entries({
    client_id: grant.client.client_id,
    response_type: 'code',
    redirect_uri: request.redirectUri,
    state: request.state,
    code_challenge: await oauth.calculatePKCECodeChallenge(request.verifier),
    code_challenge_method: 'S256',
  })) {
    url.searchParams.set(key, value);
  }
  return url;
};
const startBrowserAuthorization = async (
  { dependencies, row, persist }: GrantRequest,
  grant: Grant,
  actor?: OAuthActor,
) => {
  const { cipher, redirectUri } = dependencies;
  if (!redirectUri || !grant.metadata.authorization_endpoint) {
    throw new ApiError(
      503,
      'CONNECTION_OAUTH_CALLBACK_UNAVAILABLE',
      'The operator must configure the registered HTTPS OAuth callback URL before browser authorization.',
    );
  }
  const expires = Date.now() + 600000,
    verifier = oauth.generateRandomCodeVerifier();
  const state = sealCallbackState(cipher, {
    org_id: row.org_id,
    ...(actor ? { built_in_user_id: actor.id } : {}),
    id: row.id,
    revision: row.revision,
    nonce: oauth.generateRandomState(),
    expires_at: expires,
  });
  const url = await authorizationUrl(grant.metadata.authorization_endpoint, grant, {
    redirectUri,
    state,
    verifier,
  });
  await persist({
    ...grant.payload,
    oauth: { session: { state, verifier, expires_at: expires } },
  });
  return {
    status: 'pending' as const,
    authorization_url: url.href,
    expires_at: new Date(expires).toISOString(),
  };
};

/** Start consent, or finish a client-credentials grant at once. */
export const beginAuthorization = async (request: GrantRequest, actor?: OAuthActor) => {
  const grant = await oauthGrant(request.dependencies, request.row, true);
  // Reauthorizing a delivered grant requires an explicit credential replacement.
  if (grant.payload.oauth?.access_token) {
    throw denied('CONNECTION_REPLACE_REQUIRED');
  }
  if (grant.auth.flow === 'client_credentials') {
    const result = await requestClientCredentials(request.dependencies.settings, grant);
    return storeToken(request.persist, grant.payload, result);
  }
  if (grant.auth.flow === 'device_code') {
    return startDeviceAuthorization(request, grant);
  }
  return startBrowserAuthorization(request, grant, actor);
};

const slowDownSeconds = (error: unknown) =>
  error instanceof oauth.ResponseBodyError &&
  ['authorization_pending', 'slow_down'].includes(error.error)
    ? error.error === 'slow_down'
      ? 5
      : 0
    : undefined;
const pollDeviceCode = async (
  { dependencies, persist }: GrantRequest,
  grant: Grant,
  session: Session,
) => {
  const { metadata, client, authentication, parameters, payload } = grant;
  if (!session.device_code) {
    throw denied();
  }
  try {
    const result = await oauth.processDeviceCodeResponse(
      metadata,
      client,
      await oauth.deviceCodeGrantRequest(metadata, client, authentication, session.device_code, {
        ...dependencies.settings,
        additionalParameters: parameters,
      }),
    );
    return { result };
  } catch (error) {
    const slowDown = slowDownSeconds(error);
    if (slowDown === undefined) {
      throw denied();
    }
    const interval = (session.interval_seconds ?? 5) + slowDown;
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
    return { pending: { status: 'pending' as const, interval_seconds: interval } };
  }
};
const exchangeAuthorizationCode = async (
  { dependencies }: GrantRequest,
  grant: Grant,
  { session, query }: { session: Session; query: URLSearchParams | undefined },
) => {
  const { metadata, client, authentication, parameters } = grant;
  const { redirectUri } = dependencies;
  if (!query || !session.state || !session.verifier || !redirectUri) {
    throw denied();
  }
  if (query.has('iss') && query.get('iss') !== metadata.issuer) {
    throw denied();
  }
  const response = oauth.validateAuthResponse(metadata, client, query, session.state);
  return oauth.processAuthorizationCodeResponse(
    metadata,
    client,
    await oauth.authorizationCodeGrantRequest(
      metadata,
      client,
      authentication,
      response,
      redirectUri,
      session.verifier,
      { ...dependencies.settings, additionalParameters: parameters },
    ),
  );
};

const liveSession = (retained: Payload) => {
  const session = retained.oauth?.session;
  if (!session || session.expires_at < Date.now()) {
    throw denied('CONNECTION_CONSENT_EXPIRED');
  }
  return session;
};
/** A device code that is missing or polled before its interval stays pending. */
const devicePollNotDue = (flow: string, session: Session) =>
  flow === 'device_code' && (!session.device_code || Date.now() < (session.next_poll_at ?? 0))
    ? { status: 'pending' as const, interval_seconds: session.interval_seconds ?? 5 }
    : undefined;
/** The live consent session, or an immediate answer when none is needed or due. */
const consentSession = ({ dependencies, row }: GrantRequest, query?: URLSearchParams) => {
  const retained = readCredentialsPayload(dependencies.cipher, row);
  if (row.status !== 'active' || row.auth.type !== 'oauth2') {
    throw denied();
  }
  if (!query && retained.oauth?.access_token) {
    return { answer: { status: 'authorized' as const } };
  }
  const session = liveSession(retained);
  const pending = devicePollNotDue(row.auth.flow, session);
  return pending ? { answer: pending } : { session };
};
/** Poll a device code or exchange a browser callback code, then store the token. */
export const finishAuthorization = async (request: GrantRequest, query?: URLSearchParams) => {
  const consent = consentSession(request, query);
  if ('answer' in consent) {
    return consent.answer;
  }
  const { session } = consent;
  const grant = await oauthGrant(request.dependencies, request.row);
  if (grant.auth.flow !== 'device_code') {
    const result = await exchangeAuthorizationCode(request, grant, { session, query });
    return storeToken(request.persist, grant.payload, result);
  }
  const polled = await pollDeviceCode(request, grant, session);
  if ('pending' in polled) {
    return polled.pending;
  }
  return storeToken(request.persist, grant.payload, polled.result);
};
