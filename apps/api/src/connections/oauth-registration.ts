import * as oauth from 'oauth4webapi';
import { ApiError, connectionAuthSchema, connectionValueSchema } from '@malm/contracts';
import type { z } from 'zod';

export type OAuthConnectionAuth = Extract<z.infer<typeof connectionAuthSchema>, { type: 'oauth2' }>;
type Auth = OAuthConnectionAuth;
/** What client resolution needs from an in-progress discovery. */
export type ClientDiscovery = {
  auth: Auth;
  redirectUri?: string | undefined;
  settings: Parameters<typeof oauth.dynamicClientRegistrationRequest>[2];
};
type Registered = { client_id: string; client_auth: Auth['client_auth']; client_secret?: string };
type RegistrationTarget = {
  issuer: string;
  scopes: string[];
  redirectUri: string;
  loopback: boolean;
};
export const oauthDiscoveryUnavailable = (message: string) =>
  new ApiError(409, 'CONNECTION_OAUTH_DISCOVERY', message);

const registrationAuthMethod = (registration: oauth.OmitSymbolProperties<oauth.Client>) => {
  const method =
    registration['token_endpoint_auth_method'] ??
    (registration['client_secret'] ? 'client_secret_basic' : 'none');
  if (
    typeof method !== 'string' ||
    !['none', 'client_secret_basic', 'client_secret_post'].includes(method)
  ) {
    throw oauthDiscoveryUnavailable(
      'This OAuth client authentication method requires an explicitly registered compatible client.',
    );
  }
  return method;
};
const registeredClient = (
  auth: Auth,
  registration: oauth.OmitSymbolProperties<oauth.Client>,
  target: RegistrationTarget,
): Registered => {
  const registered = connectionAuthSchema.parse({
    ...auth,
    issuer: target.issuer,
    client_id: registration.client_id,
    client_auth: registrationAuthMethod(registration),
    scopes: target.scopes,
  });
  if (registered.type !== 'oauth2') {
    throw oauthDiscoveryUnavailable('OAuth registration returned an incompatible client.');
  }
  const clientSecret =
    registration['client_secret'] === undefined
      ? undefined
      : connectionValueSchema.parse(registration['client_secret']);
  if (registered.client_auth !== 'none' && !clientSecret) {
    throw oauthDiscoveryUnavailable(
      'The registered client requires a client secret that was not returned.',
    );
  }
  return {
    client_id: registration.client_id,
    client_auth: registered.client_auth,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
  };
};
const registerClient = async (
  discovery: ClientDiscovery,
  metadata: oauth.AuthorizationServer,
  target: RegistrationTarget,
) => {
  try {
    const registration = await oauth.processDynamicClientRegistrationResponse(
      await oauth.dynamicClientRegistrationRequest(
        metadata,
        {
          client_name: 'Malm',
          redirect_uris: [target.redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          application_type: target.loopback ? 'native' : 'web',
        },
        discovery.settings,
      ),
    );
    return registeredClient(discovery.auth, registration, target);
  } catch {
    throw oauthDiscoveryUnavailable(
      'Automatic client registration was not confirmed. Check the provider for an existing registration before retrying, or supply a registered client ID and issuer. No eval was started.',
    );
  }
};
/** A configured client wins; otherwise use a client metadata document or dynamic registration. */
export const resolveOAuthClient = async (
  discovery: ClientDiscovery,
  metadata: oauth.AuthorizationServer,
  server: { issuer: string; scopes: string[] },
): Promise<Registered> => {
  const { auth, redirectUri } = discovery;
  if (auth.client_id) {
    return { client_id: auth.client_id, client_auth: auth.client_auth };
  }
  if (!redirectUri) {
    throw oauthDiscoveryUnavailable(
      'The operator must configure the HTTPS OAuth callback before automatic client registration.',
    );
  }
  // RFC 8252 loopback client: a remote server cannot fetch a loopback metadata URL, so it registers.
  const loopback = new URL(redirectUri).protocol === 'http:';
  if (metadata['client_id_metadata_document_supported'] === true && !loopback) {
    return {
      client_id: new URL('/v1/public/oauth-client', redirectUri).href,
      client_auth: auth.client_auth,
    };
  }
  if (!metadata.registration_endpoint) {
    throw oauthDiscoveryUnavailable(
      'This authorization server requires pre-registration. Supply its registered client ID and issuer in the OAuth configuration.',
    );
  }
  return registerClient(discovery, metadata, { ...server, redirectUri, loopback });
};
