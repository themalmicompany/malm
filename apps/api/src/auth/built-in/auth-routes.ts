import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sendDevicePage } from './device-page.ts';
import { sendSignInPage } from './sign-in-page.ts';
import { sendResetPasswordPage } from './reset-password-page.ts';
import { sendAcceptInvitationPage } from './accept-invitation-page.ts';
import { sendMembersPage } from './members-page.ts';

/** The built-in HTML pages are GET-only and each is pinned to one path below. */
export const htmlPagePaths = new Set([
  '/device',
  '/sign-in',
  '/reset-password',
  '/accept-invitation',
  '/members',
]);

/** Copy the client headers, replacing any forwarded address with the peer's own. */
const forwardedHeaders = (request: FastifyRequest) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (name === 'x-forwarded-for' || name === 'x-real-ip') {
      continue;
    }
    for (const item of value === undefined ? [] : [value].flat()) {
      headers.append(name, item);
    }
  }
  headers.set('x-forwarded-for', request.ip);
  return headers;
};

const sendAuthResponse = async (reply: FastifyReply, response: Response) => {
  reply.status(response.status);
  response.headers.forEach((value, key) => {
    if (key !== 'set-cookie' && key !== 'content-length') {
      reply.header(key, value);
    }
  });
  const setCookies = response.headers.getSetCookie();
  if (setCookies.length) {
    reply.header('set-cookie', setCookies);
  }
  return reply.send(response.body ? await response.text() : null);
};

export const builtInAuthRoutes = (
  publicApi: FastifyInstance,
  builtInAuth: {
    handler: (request: Request) => Promise<Response>;
    signInOrigins?: string[];
  },
) => {
  const handler = builtInAuth.handler;
  const signInOrigins = builtInAuth.signInOrigins ?? [];
  publicApi.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    exposeHeadRoute: false,
    bodyLimit: 64 * 1024,
    config: { access: 'built_in_auth' },
    handler: async (request, reply) => {
      const response = await handler(
        new Request(new URL(request.url, 'http://localhost'), {
          method: request.method,
          headers: forwardedHeaders(request),
          ...(request.body === undefined
            ? {}
            : {
                body:
                  typeof request.body === 'string' ? request.body : JSON.stringify(request.body),
              }),
        }),
      );
      return sendAuthResponse(reply, response);
    },
  });
  publicApi.get(
    '/device',
    { exposeHeadRoute: false, config: { access: 'html_page' } },
    (_request, reply) => sendDevicePage(reply),
  );
  publicApi.get(
    '/sign-in',
    { exposeHeadRoute: false, config: { access: 'html_page' } },
    (_request, reply) => sendSignInPage(reply, signInOrigins),
  );
  publicApi.get(
    '/reset-password',
    { exposeHeadRoute: false, config: { access: 'html_page' } },
    (_request, reply) => sendResetPasswordPage(reply),
  );
  publicApi.get(
    '/accept-invitation',
    { exposeHeadRoute: false, config: { access: 'html_page' } },
    (_request, reply) => sendAcceptInvitationPage(reply),
  );
  publicApi.get(
    '/members',
    { exposeHeadRoute: false, config: { access: 'html_page' } },
    (_request, reply) => sendMembersPage(reply),
  );
};
