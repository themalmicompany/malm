import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { requestScopeSchema } from '../request-handling/request.schema.ts';
import { actorFields, type RequestContext } from '../request-handling/request-context.ts';
import type { createTelemetry } from './telemetry.ts';

type Telemetry = ReturnType<typeof createTelemetry>;
type Outcome = 'completed' | 'aborted' | 'timeout';

const requestMethod = (method: string) =>
  ['GET', 'POST', 'PUT', 'HEAD', 'DELETE', 'PATCH', 'OPTIONS'].includes(method) ? method : 'OTHER';

const scopeAttributes = (scope: z.infer<typeof requestScopeSchema>) => ({
  ...(scope.orgId ? { 'malm.organization.id': scope.orgId } : {}),
  ...(scope.evaluationId ? { 'malm.evaluation.id': scope.evaluationId } : {}),
  ...(scope.executionId ? { 'malm.execution.id': scope.executionId } : {}),
});

const requestFinisher =
  (telemetry: Telemetry, { spans, principals }: RequestContext) =>
  (request: FastifyRequest, status: number, outcome: Outcome) => {
    const observation = spans.get(request);
    if (!observation) {
      return;
    }
    spans.delete(request);
    const method = requestMethod(request.method);
    const route = request.routeOptions.url ?? 'unmatched';
    const duration_ms = performance.now() - observation.started;
    const principal = principals.get(request);
    const scope = requestScopeSchema.safeParse(request.params);
    if (scope.success) {
      observation.span.setAttributes(scopeAttributes(scope.data));
    }
    telemetry.finish(observation.span, method, route, status, { duration_ms, outcome });
    request.log.info({
      timestamp: new Date().toISOString(),
      severity: 'INFO',
      service_name: 'malm-api',
      service_version: process.env['OTEL_SERVICE_VERSION'] ?? 'development',
      ...(scope.success
        ? {
            organization_id: scope.data.orgId,
            evaluation_id: scope.data.evaluationId,
            execution_id: scope.data.executionId,
          }
        : {}),
      ...actorFields(principal),
      event: 'http_request',
      trace_id: observation.span.spanContext().traceId,
      span_id: observation.span.spanContext().spanId,
      method,
      route,
      status,
      outcome,
      duration_ms,
      request_id: request.id,
    });
  };

/** Open a span per request and close it once, whichever way the request ends. */
export const observeRequests = (
  app: FastifyInstance,
  telemetry: Telemetry,
  context: RequestContext,
) => {
  const finishRequest = requestFinisher(telemetry, context);
  app.addHook('onRequest', (request, reply, done) => {
    context.spans.set(request, {
      started: performance.now(),
      span: telemetry.start(
        requestMethod(request.method),
        request.routeOptions.url ?? 'unmatched',
        request.headers['traceparent'],
      ),
    });
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) {
        finishRequest(request, 499, 'aborted');
      }
    });
    done();
  });
  app.addHook('onResponse', (request, reply, done) => {
    finishRequest(request, reply.statusCode, 'completed');
    done();
  });
  app.addHook('onRequestAbort', (request, done) => {
    finishRequest(request, 499, 'aborted');
    done();
  });
  app.addHook('onTimeout', (request, _reply, done) => {
    finishRequest(request, 504, 'timeout');
    done();
  });
};
