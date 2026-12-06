# Observability

`apps/api/src/observability` gives every server process the same three signals:

- **Logs**: one JSON line per event on stderr, with `timestamp`, `severity`,
  `service_name`, `service_version`, `event`, `outcome`, `trace_id` and `span_id`.
- **Traces**: OpenTelemetry over OTLP/HTTP, ratio-sampled (10% by default).
  Spans are capped at 32 attributes of 256 characters, with no events or links.
- **Metrics**: Prometheus text from `startMetricsServer`, bound to `127.0.0.1`
  unless configured otherwise.

## What each process emits

| Process | Service name | Signals |
| --- | --- | --- |
| API | `malm-api` | An `http_request` log per request (route template, status, duration, actor, organization and execution IDs). `/metrics` on the private listener: request counts, durations, outcomes, evaluation phases, Postgres up. |
| Controller | `malm-execution-controller` | Metrics on `CONTROLLER_METRICS_PORT` (3115): attempts by status, retained attempts, active trials, phase durations (runtime, stop, capture, upload, release), memory and disk headroom. |
| Model gateway | | Metrics on loopback port 3114 only; the port trials reach has none. |
| Report publisher | `malm-report-publisher` | Logs and traces. |

Storage and model calls add spans and `dependency_operation_finished` logs
(`operations.ts`). The CLI sends `MALM_TRACEPARENT` as W3C trace context, so a
CLI command and its API calls share a trace.

## Privacy

Logs and spans carry IDs, route templates and outcomes, never request bodies,
connection values or prompts. Attribute values are length-capped. Trials never
hold model provider keys.

## Configuration

`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_SERVICE_VERSION`,
`OTEL_DEPLOYMENT_ENVIRONMENT` and `OTEL_TRACES_SAMPLER_ARG`
(`telemetry.schema.ts`). The Helm chart sets them from `telemetry.*` values.
With no endpoint, traces are not exported.

Malm Cloud runs this same code; its dashboards and alerts live in a private repo.
