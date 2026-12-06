import type { Span } from '@opentelemetry/api';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Server } from 'node:https';
import { createTelemetry } from '../../../observability/telemetry.ts';

/**
 * Request spans, traceparent propagation, per-request metrics and one JSON log line.
 * Metrics are served only by the loopback 3114 server; this trial-facing port has no
 * `/metrics` route.
 */
export const observeModelGatewayRequests = (
  api: FastifyInstance<Server>,
  supplied?: ReturnType<typeof createTelemetry>,
) => {
  const telemetry = supplied ?? createTelemetry({ serviceName: 'malm-model-gateway' });
  if (!supplied) {
    api.addHook('onClose', () => telemetry.shutdown());
  }
  const observations = new WeakMap<
    FastifyRequest,
    {
      span: Span;
      method: string;
      route: string;
      started: number;
      finished: boolean;
    }
  >();
  api.addHook('onRoute', (route) => {
    const handler = route.handler;
    route.handler = function (request, reply) {
      return telemetry.run('model_gateway.request', observations.get(request)?.span, () =>
        Promise.resolve(handler.call(this, request, reply)),
      );
    };
  });
  const context = (request: FastifyRequest) => {
    const observation = observations.get(request);
    return {
      trace_id: observation?.span.spanContext().traceId,
      span_id: observation?.span.spanContext().spanId,
    };
  };
  const finish = (
    request: FastifyRequest,
    status: number,
    outcome: 'completed' | 'aborted' | 'timeout',
  ) => {
    const observation = observations.get(request);
    if (!observation || observation.finished) {
      return;
    }
    observation.finished = true;
    const duration_ms = performance.now() - observation.started;
    telemetry.finish(observation.span, observation.method, observation.route, status, {
      duration_ms,
      outcome,
    });
    request.log.info({
      timestamp: new Date().toISOString(),
      severity: 'INFO',
      service_name: 'malm-model-gateway',
      service_version: process.env['OTEL_SERVICE_VERSION'] ?? 'development',
      event: 'model_gateway_http_request',
      ...context(request),
      method: observation.method,
      route: observation.route,
      status,
      outcome,
      duration_ms,
      request_id: request.id,
    });
  };
  api.addHook('onRequest', (request, _reply, done) => {
    const method = ['GET', 'POST', 'PUT', 'HEAD', 'DELETE', 'PATCH', 'OPTIONS'].includes(
      request.method,
    )
      ? request.method
      : 'OTHER';
    const route = request.routeOptions.url ?? 'unmatched';
    observations.set(request, {
      span: telemetry.start(method, route, request.headers['traceparent']),
      method,
      route,
      started: performance.now(),
      finished: false,
    });
    done();
  });
  api.addHook('onResponse', (request, reply, done) => {
    finish(request, reply.statusCode, 'completed');
    done();
  });
  api.addHook('onRequestAbort', (request, done) => {
    finish(request, 499, 'aborted');
    done();
  });
  api.addHook('onTimeout', (request, _reply, done) => {
    finish(request, 504, 'timeout');
    done();
  });
  return { context };
};
