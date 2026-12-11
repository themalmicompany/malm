import * as oauth from 'oauth4webapi';
import { connectionHttpsUrlSchema, connectionAuthSchema, toJsonValue } from '@malm/contracts';
import type { publicOAuthRequest } from './oauth.ts';
import {
  resolveOAuthClient,
  type ClientDiscovery,
  type OAuthConnectionAuth,
} from './oauth-registration.ts';
import { oauthDiscoveryUnavailable } from './oauth-errors.ts';

type Request = typeof publicOAuthRequest;
type Challenge = Record<string, string>;
type ChallengeState = { challenges: Challenge[]; current?: Challenge | undefined };
type Discovery = ClientDiscovery & {
  request: Request;
  settings: ReturnType<typeof discoverySettings>;
};

const discoverySettings = (request: Request) => ({
  [oauth.customFetch]: request,
  signal: () => AbortSignal.timeout(5000),
});
const getDocument = (request: Request, url: string, accept = 'application/json') =>
  request(url, { method: 'GET', redirect: 'manual', body: undefined, headers: { accept } });

const challengeParts = (header: string) => {
  if (header.length > 8192) {
    throw oauthDiscoveryUnavailable('OAuth challenge exceeds its size allowance.');
  }
  const parts = header.match(/(?:[^",]|"(?:\\.|[^"\\])*")+/gu) ?? [];
  if (parts.join(',') !== header) {
    throw oauthDiscoveryUnavailable(
      'Malformed OAuth challenge. Check the MCP server authentication response.',
    );
  }
  return parts;
};
const addChallengeParameter = (current: Challenge, parameter: string) => {
  const pair =
    /^([!#$%&'*+.^_`|~\w-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([!#$%&'*+.^_`|~\w-]+))$/u.exec(
      parameter,
    );
  const key = pair?.[1]?.toLowerCase();
  if (!pair || !key || Object.hasOwn(current, key)) {
    throw oauthDiscoveryUnavailable(
      'Malformed or duplicate Bearer challenge parameter. Check the MCP server.',
    );
  }
  current[key] = (pair[2] ?? pair[3] ?? '').replaceAll(/\\(.)/gu, '$1');
};
/** A scheme token starts a new challenge; only Bearer challenges collect parameters. */
const readChallengePart = (state: ChallengeState, part: string) => {
  const scheme = /^\s*([!#$%&'*+.^_`|~\w-]+)(?:\s+(?!\s*=)|$)(.*)$/u.exec(part);
  let parameter = part.trim();
  if (scheme) {
    state.current = scheme[1]?.toLowerCase() === 'bearer' ? {} : undefined;
    if (state.current) {
      state.challenges.push(state.current);
    }
    parameter = scheme[2] ?? '';
  }
  if (state.current && parameter) {
    addChallengeParameter(state.current, parameter);
  }
};

/** Split challenges only at unquoted commas; never treat another scheme's parameters as Bearer. */
export const bearerChallenge = (header: string | null) => {
  if (!header) {
    return {};
  }
  const state: ChallengeState = { challenges: [] };
  for (const part of challengeParts(header)) {
    readChallengePart(state, part);
  }
  if (state.challenges.length > 1) {
    throw oauthDiscoveryUnavailable(
      'Multiple Bearer challenges were returned. Configure an explicit OAuth issuer and scopes.',
    );
  }
  return state.challenges[0] ?? {};
};

const fetchResourceMetadata = async (discovery: Discovery, resource: URL, challenge: Challenge) => {
  if (challenge['resource_metadata']) {
    const metadataUrl = connectionHttpsUrlSchema.parse(challenge['resource_metadata']);
    return getDocument(discovery.request, metadataUrl);
  }
  const response = await oauth.resourceDiscoveryRequest(resource, discovery.settings);
  if (response.status === 404 && resource.pathname !== '/') {
    return getDocument(
      discovery.request,
      new URL('/.well-known/oauth-protected-resource', resource).href,
    );
  }
  return response;
};
/** Configured scopes win, then the Bearer challenge, then the resource metadata. */
const resourceScopes = (
  auth: OAuthConnectionAuth,
  challenge: Challenge,
  metadata: oauth.ResourceServer,
): string[] => {
  if (auth.scopes.length) {
    return auth.scopes;
  }
  return challenge['scope']?.split(/\s+/u).filter(Boolean) ?? metadata.scopes_supported ?? [];
};
/** Without an explicit issuer, find the one authorization server the MCP resource names. */
const discoverResourceIssuer = async (discovery: Discovery) => {
  const { auth } = discovery;
  if (!auth.resource) {
    throw oauthDiscoveryUnavailable('Supply an MCP resource URL or OAuth issuer.');
  }
  const resource = new URL(auth.resource);
  const probe = await getDocument(
    discovery.request,
    resource.href,
    'application/json, text/event-stream',
  );
  const challenge = bearerChallenge(
    probe.status === 401 ? probe.headers.get('www-authenticate') : null,
  );
  const metadata = await oauth.processResourceDiscoveryResponse(
    resource,
    await fetchResourceMetadata(discovery, resource, challenge),
  );
  if (
    !Array.isArray(metadata.authorization_servers) ||
    metadata.authorization_servers.length !== 1
  ) {
    throw oauthDiscoveryUnavailable(
      'MCP metadata must identify one authorization server for automatic setup. Supply the intended issuer explicitly when multiple servers are offered.',
    );
  }
  const issuer = connectionHttpsUrlSchema.parse(metadata.authorization_servers[0]);
  return { issuer, scopes: resourceScopes(auth, challenge, metadata) };
};

const authorizationServerUrls = (issuerUrl: URL) => {
  const path = issuerUrl.pathname === '/' ? '' : issuerUrl.pathname;
  const urls = [
    new URL(`/.well-known/oauth-authorization-server${path}`, issuerUrl),
    new URL(`/.well-known/openid-configuration${path}`, issuerUrl),
    new URL(
      `${issuerUrl.pathname.replace(/\/$/u, '')}/.well-known/openid-configuration`,
      issuerUrl,
    ),
  ];
  return [...new Map(urls.map((url) => [url.href, url])).values()];
};
const discoverAuthorizationServer = async (request: Request, issuer: string) => {
  const issuerUrl = new URL(issuer);
  for (const url of authorizationServerUrls(issuerUrl)) {
    const response = await getDocument(request, url.href);
    if ([404, 405].includes(response.status)) {
      continue;
    }
    // Invalid metadata is not permission to try an unrelated issuer or registration endpoint.
    return await oauth.processDiscoveryResponse(issuerUrl, response);
  }
  throw oauthDiscoveryUnavailable(
    'OAuth metadata was not found. Check the issuer or MCP protected-resource metadata.',
  );
};
const assertAuthorizationServer = (
  auth: OAuthConnectionAuth,
  metadata: oauth.AuthorizationServer,
) => {
  for (const endpoint of [
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.registration_endpoint,
    metadata.device_authorization_endpoint,
  ]) {
    if (endpoint) {
      connectionHttpsUrlSchema.parse(endpoint);
    }
  }
  if (
    auth.flow === 'authorization_code' &&
    metadata.code_challenge_methods_supported &&
    !metadata.code_challenge_methods_supported.includes('S256')
  ) {
    throw oauthDiscoveryUnavailable(
      'This authorization server does not advertise PKCE S256. Register a compatible OAuth client/server before authorizing.',
    );
  }
};

export const discoverConnectionOAuth = async (
  auth: OAuthConnectionAuth,
  request: Request,
  redirectUri?: string,
) => {
  const discovery: Discovery = { auth, request, redirectUri, settings: discoverySettings(request) };
  const { issuer, scopes } = auth.issuer
    ? { issuer: auth.issuer, scopes: auth.scopes }
    : await discoverResourceIssuer(discovery);
  connectionAuthSchema.parse({ ...auth, issuer, scopes });
  const metadata = await discoverAuthorizationServer(request, issuer);
  assertAuthorizationServer(auth, metadata);
  const client = await resolveOAuthClient(discovery, metadata, { issuer, scopes });
  connectionAuthSchema.parse({ ...auth, issuer, client_id: client.client_id, scopes });
  return {
    issuer,
    client_id: client.client_id,
    client_auth: client.client_auth,
    ...(client.client_secret ? { client_secret: client.client_secret } : {}),
    scopes,
    metadata: toJsonValue(metadata),
  };
};
