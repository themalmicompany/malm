import type { HTTPMethods, RouteOptions } from 'fastify';
import { routeAccessSchema, type accessClassSchema } from './request.schema.ts';
import type { z } from 'zod';
import {
  browserAnalysisApiPath,
  browserReportApiPath,
} from '../evals/results/http/browser-report.ts';
import { htmlPagePaths } from '../auth/built-in/auth-routes.ts';

type RouteMethod = HTTPMethods | HTTPMethods[];

const methodsWithin = (method: RouteMethod, allowed: string[]) =>
  [method].flat().every((item) => allowed.includes(item));

/** Access classes pinned to exact paths and methods; the rest are unconstrained here. */
const pinnedRoutes: Partial<
  Record<z.infer<typeof accessClassSchema>, (route: RouteOptions) => boolean>
> = {
  oauth_callback: (route) =>
    route.url === '/v1/connections/oauth/callback' && route.method === 'GET',
  browser_session: (route) =>
    [browserReportApiPath, browserAnalysisApiPath].includes(route.url) && route.method === 'GET',
  built_in_auth: (route) =>
    route.url === '/api/auth/*' && methodsWithin(route.method, ['GET', 'POST']),
  html_page: (route) => htmlPagePaths.has(route.url) && methodsWithin(route.method, ['GET']),
  public: (route) =>
    route.url.startsWith('/v1/public/') && methodsWithin(route.method, ['GET', 'HEAD']),
};

export const assertRouteAccess = (listener: 'public' | 'private', route: RouteOptions) => {
  const { access } = routeAccessSchema.parse(route.config);
  const listenerAccepts = listener === 'private' ? access === 'internal' : access !== 'internal';
  const pinned = pinnedRoutes[access];
  if (!listenerAccepts || (pinned && !pinned(route))) {
    throw new Error('Route access does not match its listener and public projection boundary.');
  }
};
