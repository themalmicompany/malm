import { expect, test } from 'vitest';
import { ExportResultCode } from '@opentelemetry/core';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { createTelemetry, startMetricsServer } from './telemetry.ts';

const scope = {
  organization_id: '11111111-1111-4111-8111-111111111111',
  evaluation_id: '22222222-2222-4222-8222-222222222222',
  execution_id: '33333333-3333-4333-8333-333333333333',
  request_id: '44444444-4444-4444-8444-444444444444',
  owner_epoch: 1,
};

test('worker phase and dependency retain the accepted trace, safe scope and failed outcome', async () => {
  const exporter = new InMemorySpanExporter();
  const telemetry = createTelemetry({
    exporter,
    sampleRatio: 1,
    serviceName: 'malm-eval-supervisor',
    serviceVersion: 'test-release',
    environment: 'production',
  });
  try {
    const failure = new Error('PRIVATE_PROVIDER_BODY_CANARY');
    await expect(
      telemetry.phase(
        'execution',
        scope,
        '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
        () => telemetry.operations.run('model.issue', () => Promise.reject(failure)),
      ),
    ).rejects.toBe(failure);
    await telemetry.flush();
    const spans = exporter.getFinishedSpans();
    expect(
      spans.map((span) => ({
        name: span.name,
        trace_id: span.spanContext().traceId,
        status: span.status.code,
        service: span.resource.attributes['service.name'],
        version: span.resource.attributes['service.version'],
        environment: span.resource.attributes['deployment.environment.name'],
      })),
    ).toStrictEqual([
      {
        name: 'model.issue',
        trace_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        status: 2,
        service: 'malm-eval-supervisor',
        version: 'test-release',
        environment: 'production',
      },
      {
        name: 'eval.execution',
        trace_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        status: 2,
        service: 'malm-eval-supervisor',
        version: 'test-release',
        environment: 'production',
      },
    ]);
    expect(spans[0]?.parentSpanContext?.spanId).toBe(spans[1]?.spanContext().spanId);
    expect(spans[1]?.parentSpanContext?.spanId).toBe('bbbbbbbbbbbbbbbb');
    expect(
      JSON.stringify(
        spans.map(({ name, attributes, events, status, resource }) => ({
          name,
          attributes,
          events,
          status,
          resource: resource.attributes,
        })),
      ),
    ).not.toContain('PRIVATE_PROVIDER_BODY_CANARY');
    expect(telemetry.metrics()).toContain(
      'malm_eval_phases_total{phase="execution",outcome="failed"} 1',
    );
    expect(
      await telemetry.phase('cleanup', scope, undefined, () => Promise.resolve('released')),
    ).toBe('released');
  } finally {
    await telemetry.shutdown();
  }
});

test('failed telemetry export preserves completed work and reports failure', async () => {
  const telemetry = createTelemetry({
    sampleRatio: 1,
    exporter: {
      export: (_spans, done) => {
        done({ code: ExportResultCode.FAILED });
      },
      shutdown: () => Promise.resolve(),
    },
  });
  try {
    await expect(
      telemetry.phase('evidence', scope, undefined, () => Promise.resolve({ retained: true })),
    ).resolves.toStrictEqual({ retained: true });
    await telemetry.flush();
    expect(telemetry.metrics()).toContain('malm_telemetry_export_failed_spans_total 1');
  } finally {
    await telemetry.shutdown();
  }
});

test('private metrics server handles asynchronous data and shuts down cleanly', async () => {
  const server = await startMetricsServer(() => Promise.resolve('malm_postgres_up 1\n'), 0);
  try {
    expect.assert(server.address && typeof server.address !== 'string');
    expect(server.address.address).toBe('127.0.0.1');
    const origin = `http://127.0.0.1:${String(server.address.port)}`;
    const response = await fetch(origin + '/metrics');
    expect({ status: response.status, body: await response.text() }).toStrictEqual({
      status: 200,
      body: 'malm_postgres_up 1\n',
    });
    expect((await fetch(origin + '/other')).status).toBe(404);
  } finally {
    await server.close();
  }
});

test('failed async metric collection returns an unhealthy scrape rather than HTTP 200', async () => {
  const server = await startMetricsServer(
    () => Promise.reject(new Error('private database detail')),
    0,
  );
  try {
    expect.assert(server.address && typeof server.address !== 'string');
    const response = await fetch(`http://127.0.0.1:${String(server.address.port)}/metrics`);
    expect({ status: response.status, body: await response.text() }).toStrictEqual({
      status: 503,
      body: '',
    });
  } finally {
    await server.close();
  }
});
