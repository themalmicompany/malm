export { startMetricsServer } from './metrics.ts';
import {
  ROOT_CONTEXT,
  trace,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  type Span,
} from '@opentelemetry/api';
import {
  BatchSpanProcessor,
  TracerProvider,
  TraceIdRatioBasedSampler,
  type SpanExporter,
} from '@opentelemetry/sdk-trace';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { writeSync } from 'node:fs';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { runtimeTelemetrySchema } from './telemetry.schema.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { traceparentSchema, type OperationTelemetry } from '@malm/contracts';
import { createOperationTelemetry } from './operations.ts';
import { observeSpanBuffer } from './buffer.ts';

/** Capabilities consumed by background services; exporters remain owned by the application. */
export type ServiceTelemetry = {
  operations: OperationTelemetry;
  consumer(name: string, parent?: string, startTime?: Date): Span;
  traceparent(span?: Span): string | undefined;
  run<T>(name: string, parent: Span | undefined, work: () => Promise<T>): Promise<T>;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  metrics(): string;
};

const reportFailure = (operation: 'export' | 'flush' | 'shutdown') => {
  try {
    writeSync(process.stderr.fd, JSON.stringify({ event: 'telemetry_failed', operation }) + '\n');
  } catch {
    // Diagnostics must remain optional when stderr is closed or full.
  }
};

const observeExporter = (
  exporter: SpanExporter,
  observed: (failed: number) => void,
): SpanExporter => {
  let shutdown: Promise<void> | undefined;
  return {
    export: (spans, callback) => {
      exporter.export(spans, (result) => {
        observed(result.code ? spans.length : 0);
        if (result.code) {
          reportFailure('export');
          callback({ code: result.code, error: new Error('Telemetry export failed') });
        } else {
          callback(result);
        }
      });
    },
    shutdown: () => (shutdown ??= exporter.shutdown()),
  };
};

const settle = async (operation: 'flush' | 'shutdown', work: () => Promise<void>) => {
  try {
    await work();
  } catch {
    reportFailure(operation);
  }
};

export const createTelemetry = (
  options: {
    exporter?: SpanExporter;
    sampleRatio?: number;
    serviceName?: string;
    serviceVersion?: string;
    environment?: string;
  } = {},
) => {
  let failedSpans = 0;
  let exportHealthy = true;
  const buffer = observeSpanBuffer();
  const exporter = options.exporter
    ? observeExporter(options.exporter, (count) => {
        failedSpans += count;
        exportHealthy = count === 0;
      })
    : undefined;
  const provider = new TracerProvider({
    spanLimits: {
      attributeValueLengthLimit: 256,
      attributeCountLimit: 32,
      eventCountLimit: 0,
      linkCountLimit: 0,
    },
    resource: resourceFromAttributes({
      'service.name': options.serviceName ?? 'malm-api',
      'service.version': options.serviceVersion ?? 'development',
      'deployment.environment.name': options.environment ?? 'development',
    }),
    sampler: new TraceIdRatioBasedSampler(options.sampleRatio ?? 0.1),
    spanProcessors: exporter
      ? [
          new BatchSpanProcessor({
            exporter,
            maxQueueSize: 512,
            maxExportBatchSize: 64,
            scheduledDelayMillis: 1000,
            exportTimeoutMillis: 1000,
            selfObsMeterProvider: buffer.provider,
          }),
        ]
      : [],
  });
  const tracer = provider.getTracer(options.serviceName ?? 'malm-api', '0.1.0');
  const activeSpan = new AsyncLocalStorage<Span>();
  const operations = createOperationTelemetry((operation) => {
    const parent = activeSpan.getStore();
    return tracer.startSpan(
      operation,
      { kind: operation === 'model.issue' ? SpanKind.INTERNAL : SpanKind.CLIENT },
      parent ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT,
    );
  }, options.serviceName ?? 'malm-api');
  const counts = new Map<string, number>();
  const durations = new Map<string, { count: number; seconds: number }>();
  const outcomes = new Map<string, number>();
  const parentContext = (parent?: string | string[]) => {
    let context = ROOT_CONTEXT;
    const parsed = traceparentSchema.safeParse(parent);
    if (parsed.success) {
      context = trace.setSpanContext(context, {
        traceId: parsed.data.slice(3, 35),
        spanId: parsed.data.slice(36, 52),
        traceFlags: parseInt(parsed.data.slice(53), 16) & TraceFlags.SAMPLED,
        isRemote: true,
      });
    }
    return context;
  };
  const start = (method: string, route: string, parent?: string | string[]) =>
    tracer.startSpan(
      'http.request',
      { kind: SpanKind.SERVER, attributes: { 'http.request.method': method, 'http.route': route } },
      parentContext(parent),
    );
  const finish = (
    span: Span,
    method: string,
    route: string,
    status: number,
    observation?: { duration_ms: number; outcome: 'completed' | 'aborted' | 'timeout' },
  ) => {
    const key = `method="${method}",route="${route}",status="${String(status)}"`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    span.setAttribute('http.response.status_code', status);
    if (observation) {
      const duration = durations.get(key) ?? { count: 0, seconds: 0 };
      duration.count++;
      duration.seconds += observation.duration_ms / 1000;
      durations.set(key, duration);
      const outcome = `method="${method}",route="${route}",outcome="${observation.outcome}"`;
      outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
      span.setAttribute('malm.http.outcome', observation.outcome);
    }
    if (status >= 500 || (observation && observation.outcome !== 'completed')) {
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    span.end();
  };
  const run = async <T>(
    name: string,
    parent: Span | undefined,
    work: () => Promise<T>,
  ): Promise<T> => {
    const context = parent ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT;
    const span = tracer.startSpan(name, {}, context);
    try {
      return await activeSpan.run(span, work);
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  };
  const phases = new Map<string, { count: number; seconds: number }>();
  return {
    phase: async <T>(
      phase:
        | 'inputs'
        | 'preparation'
        | 'execution'
        | 'grade'
        | 'judge'
        | 'render'
        | 'evidence'
        | 'cleanup'
        | 'recovery'
        | 'publication',
      scope: {
        organization_id: string;
        evaluation_id: string;
        execution_id: string;
        request_id: string;
        owner_epoch?: number;
      },
      parent: string | undefined,
      work: () => Promise<T>,
    ): Promise<T> => {
      const started = performance.now();
      const span = tracer.startSpan(`eval.${phase}`, {}, parentContext(parent));
      span.setAttributes({
        'malm.organization.id': scope.organization_id,
        'malm.evaluation.id': scope.evaluation_id,
        'malm.execution.id': scope.execution_id,
        'malm.request.id': scope.request_id,
        ...(scope.owner_epoch === undefined ? {} : { 'malm.owner_epoch': scope.owner_epoch }),
      });
      const log = (event: string, outcome: string) => {
        try {
          writeSync(
            process.stderr.fd,
            JSON.stringify({
              timestamp: new Date().toISOString(),
              severity: outcome === 'failed' ? 'ERROR' : 'INFO',
              service_name: options.serviceName ?? 'malm-api',
              service_version: options.serviceVersion ?? 'development',
              event,
              phase,
              outcome,
              ...scope,
              trace_id: span.spanContext().traceId,
              span_id: span.spanContext().spanId,
              duration_ms: Math.max(0, performance.now() - started),
            }) + '\n',
          );
        } catch {
          reportFailure('export');
        }
      };
      log('eval_phase_started', 'started');
      let outcome = 'failed';
      try {
        const result = await activeSpan.run(span, work);
        outcome = 'completed';
        return result;
      } finally {
        if (outcome === 'failed') {
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        span.setAttribute('malm.outcome', outcome);
        const key = `phase="${phase}",outcome="${outcome}"`;
        const observation = phases.get(key) ?? { count: 0, seconds: 0 };
        observation.count++;
        observation.seconds += Math.max(0, performance.now() - started) / 1000;
        phases.set(key, observation);
        log('eval_phase_finished', outcome);
        span.end();
      }
    },
    operations,
    start,
    finish,
    run,
    consumer: (name: string, parent?: string, startTime?: Date) =>
      tracer.startSpan(
        name,
        { kind: SpanKind.CONSUMER, ...(startTime ? { startTime } : {}) },
        parentContext(parent),
      ),
    traceparent: (span?: Span) => {
      if (!span) {
        return undefined;
      }
      const context = span.spanContext();
      const parent = traceparentSchema.safeParse(
        `00-${context.traceId}-${context.spanId}-${String(context.traceFlags & TraceFlags.SAMPLED).padStart(2, '0')}`,
      );
      return parent.success ? parent.data : undefined;
    },
    flush: () => settle('flush', () => provider.forceFlush()),
    shutdown: async () => {
      await settle('shutdown', () => provider.shutdown());
      // A rejected batch flush skips the SDK's exporter shutdown.
      if (exporter) {
        await settle('shutdown', () => exporter.shutdown());
      }
    },
    metrics: () =>
      '# TYPE malm_http_requests_total counter\n' +
      [...counts]
        .map(([labels, value]) => `malm_http_requests_total{${labels}} ${String(value)}`)
        .join('\n') +
      '\n' +
      (durations.size
        ? '# TYPE malm_http_request_duration_seconds summary\n' +
          [...durations]
            .map(
              ([labels, value]) =>
                `malm_http_request_duration_seconds_count{${labels}} ${String(value.count)}\n` +
                `malm_http_request_duration_seconds_sum{${labels}} ${String(value.seconds)}`,
            )
            .join('\n') +
          '\n' +
          '# TYPE malm_http_request_outcomes_total counter\n' +
          [...outcomes]
            .map(
              ([labels, value]) => `malm_http_request_outcomes_total{${labels}} ${String(value)}`,
            )
            .join('\n') +
          '\n'
        : '') +
      '# TYPE malm_eval_phases_total counter\n' +
      [...phases]
        .map(([key, value]) => `malm_eval_phases_total{${key}} ${String(value.count)}`)
        .join('\n') +
      '\n' +
      '# TYPE malm_eval_phase_duration_seconds summary\n' +
      [...phases]
        .map(
          ([key, value]) =>
            `malm_eval_phase_duration_seconds_count{${key}} ${String(value.count)}\nmalm_eval_phase_duration_seconds_sum{${key}} ${String(value.seconds)}`,
        )
        .join('\n') +
      '\n' +
      operations.metrics() +
      buffer.metrics() +
      (failedSpans
        ? `# TYPE malm_telemetry_export_failed_spans_total counter\nmalm_telemetry_export_failed_spans_total ${String(failedSpans)}\n# TYPE malm_telemetry_export_healthy gauge\nmalm_telemetry_export_healthy ${exportHealthy ? '1' : '0'}\n`
        : ''),
  };
};

export const createRuntimeTelemetry = (serviceName: string) => {
  const config = runtimeTelemetrySchema.parse(process.env);
  return createTelemetry({
    serviceName,
    serviceVersion: config.OTEL_SERVICE_VERSION,
    environment: config.OTEL_DEPLOYMENT_ENVIRONMENT,
    sampleRatio: config.OTEL_TRACES_SAMPLER_ARG,
    ...(config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
      ? {
          exporter: new OTLPTraceExporter({
            url: config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
            timeoutMillis: 1000,
          }),
        }
      : {}),
  });
};
