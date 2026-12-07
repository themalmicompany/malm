import * as oauth from 'oauth4webapi';
import {
  ApiError,
  connectionHttpsUrlSchema,
  connectionAuthSchema,
  connectionValueSchema,
  toJsonValue,
} from '@malm/contracts';
import type { z } from 'zod';
import type { publicOAuthRequest } from './oauth.ts';

type Auth = Extract<z.infer<typeof connectionAuthSchema>, { type: 'oauth2' }>;
const unavailable = (message: string) => new ApiError(409, 'CONNECTION_OAUTH_DISCOVERY', message);

/** Split challenges only at unquoted commas; never treat another scheme's parameters as Bearer. */
export const bearerChallenge = (header: string | null) => {
  if (!header) {
    return {};
  }
  if (header.length > 8192) {
    throw unavailable('OAuth challenge exceeds its size allowance.');
  }
  const parts = header.match(/(?:[^",]|"(?:\\.|[^"\\])*")+/gu) ?? [];
  if (parts.join(',') !== header) {
    throw unavailable('Malformed OAuth challenge. Check the MCP server authentication response.');
  }
  const challenges: Record<string, string>[] = [];
  let current: Record<string, string> | undefined;
  for (const part of parts) {
    const scheme = /^\s*([!#$%&'*+.^_`|~\w-]+)(?:\s+(?!\s*=)|$)(.*)$/u.exec(part);
    let parameter = part.trim();
    if (scheme) {
      current = scheme[1]?.toLowerCase() === 'bearer' ? {} : undefined;
      if (current) {
        challenges.push(current);
      }
      parameter = scheme[2] ?? '';
    }
    if (!current || !parameter) {
      continue;
    }
    const pair =
      /^([!#$%&'*+.^_`|~\w-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([!#$%&'*+.^_`|~\w-]+))$/u.exec(
        parameter,
      );
    const key = pair?.[1]?.toLowerCase();
    if (!key || Object.hasOwn(current, key)) {
      throw unavailable('Malformed or duplicate Bearer challenge parameter. Check the MCP server.');
    }
    current[key] = (pair?.[2] ?? pair?.[3] ?? '').replace(/\\(.)/gu, '$1');
  }
  if (challenges.length > 1) {
    throw unavailable(
      'Multiple Bearer challenges were returned. Configure an explicit OAuth issuer and scopes.',
    );
  }
  return challenges[0] ?? {};
};

export const discoverConnectionOAuth = async (
  auth: Auth,
  request: typeof publicOAuthRequest,
  redirectUri?: string,
) => {
  const settings = { [oauth.customFetch]: request, signal: () => AbortSignal.timeout(5000) };
  let issuer = auth.issuer;
  let scopes = auth.scopes;
  if (!issuer) {
    if (!auth.resource) {
      throw unavailable('Supply an MCP resource URL or OAuth issuer.');
    }
    const resource = new URL(auth.resource);
    const probe = await request(resource.href, {
      method: 'GET',
      redirect: 'manual',
      body: undefined,
      headers: { accept: 'application/json, text/event-stream' },
    });
    const challenge = bearerChallenge(
      probe.status === 401 ? probe.headers.get('www-authenticate') : null,
    );
    let response: Response;
    if (challenge['resource_metadata']) {
      const metadataUrl = connectionHttpsUrlSchema.parse(challenge['resource_metadata']);
      response = await request(metadataUrl, {
        method: 'GET',
        redirect: 'manual',
        body: undefined,
        headers: { accept: 'application/json' },
      });
    } else {
      response = await oauth.resourceDiscoveryRequest(resource, settings);
      if (response.status === 404 && resource.pathname !== '/') {
        response = await request(new URL('/.well-known/oauth-protected-resource', resource).href, {
          method: 'GET',
          redirect: 'manual',
          body: undefined,
          headers: { accept: 'application/json' },
        });
      }
    }
    const metadata = await oauth.processResourceDiscoveryResponse(resource, response);
    if (
      !Array.isArray(metadata.authorization_servers) ||
      metadata.authorization_servers.length !== 1
    ) {
      throw unavailable(
        'MCP metadata must identify one authorization server for automatic setup. Supply the intended issuer explicitly when multiple servers are offered.',
      );
    }
    issuer = connectionHttpsUrlSchema.parse(metadata.authorization_servers[0]);
    if (!scopes.length) {
      scopes = challenge['scope']?.split(/\s+/u).filter(Boolean) ?? metadata.scopes_supported ?? [];
    }
  }
  connectionAuthSchema.parse({ ...auth, issuer, scopes });
  const issuerUrl = new URL(issuer);
  const urls = [
    new URL(
      `/.well-known/oauth-authorization-server${issuerUrl.pathname === '/' ? '' : issuerUrl.pathname}`,
      issuerUrl,
    ),
    new URL(
      `/.well-known/openid-configuration${issuerUrl.pathname === '/' ? '' : issuerUrl.pathname}`,
      issuerUrl,
    ),
    new URL(
      `${issuerUrl.pathname.replace(/\/$/u, '')}/.well-known/openid-configuration`,
      issuerUrl,
    ),
  ];
  let metadata: oauth.AuthorizationServer | undefined;
  for (const url of [...new Map(urls.map((url) => [url.href, url])).values()]) {
    const response = await request(url.href, {
      method: 'GET',
      redirect: 'manual',
      body: undefined,
      headers: { accept: 'application/json' },
    });
    if ([404, 405].includes(response.status)) {
      continue;
    }
    // Invalid metadata is not permission to try an unrelated issuer or registration endpoint.
    metadata = await oauth.processDiscoveryResponse(issuerUrl, response);
    break;
  }
  if (!metadata) {
    throw unavailable(
      'OAuth metadata was not found. Check the issuer or MCP protected-resource metadata.',
    );
  }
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
    throw unavailable(
      'This authorization server does not advertise PKCE S256. Register a compatible OAuth client/server before authorizing.',
    );
  }
  let clientId = auth.client_id;
  let clientAuth = auth.client_auth;
  let clientSecret: string | undefined;
  if (!clientId) {
    if (!redirectUri) {
      throw unavailable(
        'The operator must configure the HTTPS OAuth callback before automatic client registration.',
      );
    }
    // RFC 8252 loopback client: a remote server cannot fetch a loopback metadata URL, so it registers.
    const loopback = new URL(redirectUri).protocol === 'http:';
    if (metadata['client_id_metadata_document_supported'] === true && !loopback) {
      clientId = new URL('/v1/public/oauth-client', redirectUri).href;
    } else if (metadata.registration_endpoint) {
      try {
        const registration = await oauth.processDynamicClientRegistrationResponse(
          await oauth.dynamicClientRegistrationRequest(
            metadata,
            {
              client_name: 'Malm',
              redirect_uris: [redirectUri],
              grant_types: ['authorization_code', 'refresh_token'],
              response_types: ['code'],
              token_endpoint_auth_method: 'none',
              application_type: loopback ? 'native' : 'web',
            },
            settings,
          ),
        );
        const method =
          registration['token_endpoint_auth_method'] ??
          (registration['client_secret'] ? 'client_secret_basic' : 'none');
        if (
          typeof method !== 'string' ||
          !['none', 'client_secret_basic', 'client_secret_post'].includes(method)
        ) {
          throw unavailable(
            'This OAuth client authentication method requires an explicitly registered compatible client.',
          );
        }
        const registered = connectionAuthSchema.parse({
          ...auth,
          issuer,
          client_id: registration.client_id,
          client_auth: method,
          scopes,
        });
        if (registered.type !== 'oauth2') {
          throw unavailable('OAuth registration returned an incompatible client.');
        }
        clientAuth = registered.client_auth;
        clientSecret =
          registration['client_secret'] === undefined
            ? undefined
            : connectionValueSchema.parse(registration['client_secret']);
        if (clientAuth !== 'none' && !clientSecret) {
          throw unavailable(
            'The registered client requires a client secret that was not returned.',
          );
        }
        clientId = registration.client_id;
      } catch {
        throw unavailable(
          'Automatic client registration was not confirmed. Check the provider for an existing registration before retrying, or supply a registered client ID and issuer. No eval was started.',
        );
      }
    } else {
      throw unavailable(
        'This authorization server requires pre-registration. Supply its registered client ID and issuer in the OAuth configuration.',
      );
    }
  }
  connectionAuthSchema.parse({ ...auth, issuer, client_id: clientId, scopes });
  return {
    issuer,
    client_id: clientId,
    client_auth: clientAuth,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    scopes,
    metadata: toJsonValue(metadata),
  };
};
