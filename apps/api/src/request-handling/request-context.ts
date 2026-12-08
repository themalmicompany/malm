import type { FastifyRequest } from 'fastify';
import type { Span } from '@opentelemetry/api';
import type { ActorPrincipal } from '@malm/contracts';

export type RequestPrincipal = ActorPrincipal & {
  oauth_role?: string;
};

/** Per-request state the listeners' hooks and routes share. */
export type RequestContext = {
  spans: WeakMap<FastifyRequest, { span: Span; started: number }>;
  principals: WeakMap<FastifyRequest, RequestPrincipal>;
};

export const actorFields = (principal: RequestPrincipal | undefined) => ({
  actor_kind: principal ? principal.actor.kind : 'anonymous',
  actor_id: principal ? principal.actor.id : undefined,
});
